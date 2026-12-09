// Package OpenClaw For Docker tests cover QA Lab package artifact evidence.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as waitForProcessTick } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createGunzip } from "node:zlib";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import * as tar from "tar/raw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DOCKER_SELECTED_PLUGIN_BUILD_IDS_ENV } from "../../../../scripts/lib/bundled-plugin-build-entries.mjs";
import { PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH } from "../../../../scripts/lib/package-dist-inventory-contract.mts";
import { writePackageDistInventoryForPublish } from "../../../../scripts/lib/package-dist-inventory.ts";
import { collectPackageRootModules } from "../../../../scripts/lib/package-root-modules.mts";
import { restorePrepackArtifacts } from "../../../../scripts/openclaw-postpack.mjs";
import {
  preparePackageDocsMap,
  restorePackageDocsMap,
} from "../../../../scripts/package-docs-map.mjs";
import {
  preparePackageManifest,
  restorePackageManifest,
} from "../../../../scripts/package-manifest.mjs";
import {
  buildPackageArtifacts,
  packOpenClawPackageForDocker,
  parseArgs,
  prepareBundledAiRuntimePackage,
  recoverInterruptedBundledAiRuntimePackage,
  type InterruptedBundledAiRuntimeRecovery,
  runCaptureForTest,
  runCommandForTest,
  writePackageInventoryForDocker,
} from "../../../../scripts/package-openclaw-for-docker.mts";
import { maybeRepairPluginRegistryState } from "../../../../src/commands/doctor-plugin-registry.js";
import {
  createCurrentIndexWithNpmRecord,
  createManagedNpmPlugin,
  hermeticEnv,
  readRequiredPersistedInstalledPluginIndex,
} from "../../../../src/commands/doctor-plugin-registry.test-support.js";
import { listDirectoryTreeStrictSync } from "../../../../src/infra/directory-walk.js";
import { resolveInstalledPluginIndexStorePath } from "../../../../src/plugins/installed-plugin-index-store-path.js";
import { writePersistedInstalledPluginIndex } from "../../../../src/plugins/installed-plugin-index-store-write.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../../../src/state/openclaw-state-db.js";
import { withEnvAsync } from "../../../../src/test-utils/env.js";
import { createDeferred, withinTest } from "../../../helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../helpers/temp-dir.js";

const skipBundledAiRuntime = async (): Promise<() => Promise<void>> => async () => {};
// Fake-tarball tests write placeholder bytes that the real mode normalizer
// could not parse as a gzip archive.
const skipTarballModeNormalization = { normalizeTarballModes: async (): Promise<void> => {} };
const skipDocsMapLifecycle = {
  prepareDocsMap: async (): Promise<void> => {},
  restoreDocsMap: async (): Promise<void> => {},
};
const skipMetadataLifecycle = {
  ...skipDocsMapLifecycle,
  prepareChangelog: async (): Promise<void> => {},
  restoreChangelog: async (): Promise<void> => {},
};
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const tsxImport = import.meta.resolve("tsx");

function createPackageSourceFixture(prefix: string) {
  const sourceDir = tempDirs.make(prefix);
  fs.mkdirSync(path.join(sourceDir, "scripts"));
  fs.mkdirSync(path.join(sourceDir, "node_modules"));
  fs.writeFileSync(
    path.join(sourceDir, "package.json"),
    '{"name":"openclaw","version":"2026.8.1","type":"module"}\n',
  );
  // The inventory child runs from this fixture; inherit its source owner's workspace aliases.
  fs.writeFileSync(
    path.join(sourceDir, "tsconfig.json"),
    JSON.stringify({ extends: path.resolve("tsconfig.json") }),
  );
  // Run the canonical inventory producer against this fixture's files.
  // Only tsx is linked; AI staging must retain its own writable node_modules tree.
  const inventoryUrl = pathToFileURL(path.resolve("scripts/lib/package-dist-inventory.ts")).href;
  fs.writeFileSync(
    path.join(sourceDir, "scripts/write-package-dist-inventory.ts"),
    `import(${JSON.stringify(inventoryUrl)}).then(({ writePackageDistInventoryForPublish }) => writePackageDistInventoryForPublish(process.cwd()));\n`,
  );
  fs.symlinkSync(
    path.dirname(fileURLToPath(import.meta.resolve("tsx/package.json"))),
    path.join(sourceDir, "node_modules/tsx"),
    "junction",
  );
  return sourceDir;
}

function installFixtureManifestLifecycle(sourceDir: string) {
  fs.copyFileSync(
    "scripts/package-manifest.mjs",
    path.join(sourceDir, "scripts/package-manifest.mjs"),
  );
  const graphOwner = pathToFileURL(path.resolve("scripts/generate-npm-package-lock.mts")).href;
  // These synthetic bundles have no platform optionals. Supply registry metadata
  // at that external boundary; run the real collector and manifest preparation.
  fs.writeFileSync(
    path.join(sourceDir, "scripts/generate-npm-package-lock.mts"),
    `export { collectNpmPlatformOptionalDependencies } from ${JSON.stringify(graphOwner)};\n` +
      `export function generateNpmPackageLock() { return '{"packages":{}}'; }\n`,
  );
}

function createSelectedPluginPackageFixture(runtimeExtension = ".js") {
  const sourceDir = createPackageSourceFixture("openclaw-selected-plugin-source-");
  const outputDir = tempDirs.make("openclaw-selected-plugin-output-");
  const packageJson = {
    name: "openclaw",
    version: "2026.8.1",
    files: [
      "dist",
      ".openclaw-lifecycle-pending",
      "!dist/extensions/demo/**",
      "!dist/extensions/other/**",
      "!dist/extensions/*/node_modules/**",
    ],
    dependencies: { shared: "1.0.0" },
  };
  const pluginPackage = {
    name: "@openclaw/demo",
    version: packageJson.version,
    dependencies: { shared: "1.0.0", native: "2.0.0" },
    optionalDependencies: { optional: "3.0.0" },
    peerDependencies: { peer: "1.0.0" },
    peerDependenciesMeta: { peer: { optional: true } },
    openclaw: {
      extensions: ["./index.ts"],
      build: { bundledDist: false, workerEntries: ["./worker.ts"] },
      release: { publishToNpm: true },
    },
  };
  const files = {
    "package.json": JSON.stringify(packageJson),
    "extensions/demo/package.json": JSON.stringify(pluginPackage),
    "extensions/demo/openclaw.plugin.json": '{"id":"demo","configSchema":{"type":"object"}}',
    "extensions/demo/index.ts": "export {};",
    "extensions/demo/worker.ts": "export {};",
    "dist/extensions/demo/package.json": JSON.stringify({
      ...pluginPackage,
      openclaw: { ...pluginPackage.openclaw, extensions: [`./index${runtimeExtension}`] },
    }),
    "dist/extensions/demo/openclaw.plugin.json": '{"id":"demo","configSchema":{"type":"object"}}',
    [`dist/extensions/demo/index${runtimeExtension}`]:
      'export { value } from "../../shared-runtime.js";',
    [`dist/extensions/demo/worker${runtimeExtension}`]: "export {};",
    "dist/extensions/demo/node_modules/host-native/index.js": "not portable",
    "dist/extensions/other/index.js": "not selected",
    "dist/shared-runtime.js": "export const value = 42;",
  };
  for (const [relativePath, contents] of Object.entries(files)) {
    const target = path.join(sourceDir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
  return { sourceDir, outputDir, files, pluginPackage };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid === 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function readPid(filePath: string, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const pid = Number(fs.readFileSync(filePath, "utf8").trim());
      if (Number.isSafeInteger(pid) && pid > 0) {
        return pid;
      }
    }
    await sleep(5);
  }
  throw new Error(`timeout waiting for a positive pid in ${filePath}`);
}

async function expectCommandTimeoutAfterReady(
  start: () => Promise<string>,
  ready: (commandEnded: AbortSignal) => Promise<void>,
  timeoutMs = 500,
): Promise<void> {
  const realSetTimeout = globalThis.setTimeout;
  const deadlines: Array<() => void> = [];
  const expire = () => {
    for (const deadline of deadlines.splice(0)) {
      deadline();
    }
  };
  // Hold only the command deadline until the real child has installed its handlers.
  // Restore scheduling before readiness polling and all real termination/grace work.
  const timerSpy = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((callback, milliseconds, ...args) => {
      if (milliseconds !== timeoutMs) {
        return realSetTimeout(callback, milliseconds, ...args);
      }
      const timer = realSetTimeout(() => {}, milliseconds);
      deadlines.push(() => {
        clearTimeout(timer);
        callback(...args);
      });
      return timer;
    });
  try {
    let runPromise: Promise<string>;
    try {
      runPromise = start();
    } finally {
      timerSpy.mockRestore();
    }
    const commandEnded = new AbortController();
    void runPromise.then(
      () => commandEnded.abort(new Error("Command exited before readiness")),
      (error: unknown) => commandEnded.abort(error),
    );
    // Observe rejection before the first await, and join both outcomes before cleanup.
    const results = await Promise.allSettled([
      expect(runPromise).rejects.toThrow(`timed out after ${timeoutMs}ms`),
      (async () => {
        try {
          expect(deadlines).toHaveLength(1);
          await ready(commandEnded.signal);
        } finally {
          expire();
        }
      })(),
    ]);
    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
    }
  } finally {
    expire();
  }
}

// Product termination joins its direct child and gives the group a bounded reap allowance,
// but descendants have no retained handle here. Observe extinction until the test is aborted.
async function waitForDead(pid: number, signal: AbortSignal): Promise<void> {
  await withinTest(
    (async () => {
      while (isProcessAlive(pid)) {
        await waitForProcessTick(5, undefined, { signal });
      }
    })(),
    signal,
  ).catch((cause: unknown) => {
    throw new Error(`process still alive: ${pid}`, { cause });
  });
}

async function stopProcessGroup(pid: number): Promise<void> {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
  await waitForDead(-pid, AbortSignal.timeout(2_000));
}

async function waitForWindowsChildDeath(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return;
    }
    await sleep(5);
  }
  throw new Error(`process still alive: ${pid}`);
}

async function waitForExit(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
): Promise<{ signal: NodeJS.Signals | null; status: number | null }> {
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("timeout waiting for child exit")),
      timeoutMs,
    );
    child.on("close", (status, signal) => {
      clearTimeout(timeout);
      resolve({ signal, status });
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

describe("package-openclaw-for-docker", () => {
  it.each([
    { pnpmPack: false, rootDecoy: true },
    { pnpmPack: true, rootDecoy: true },
  ])(
    "packs a selected plugin's patched bundle and installed dependency closure (pnpm=$pnpmPack, root copy=$rootDecoy)",
    async ({ pnpmPack, rootDecoy }) => {
      const { sourceDir, outputDir, pluginPackage } = createSelectedPluginPackageFixture();
      const codecStore = tempDirs.make("openclaw-plugin-codec-store-");
      const codecRoot = path.join(codecStore, "node_modules/fixture-codec");
      const supportRoot = path.join(codecStore, "node_modules/codec-support");
      const pluginRoot = path.join(sourceDir, "extensions/demo");
      const selectedManifest = {
        ...pluginPackage,
        dependencies: {
          ...pluginPackage.dependencies,
          "fixture-codec": "1.0.0",
          "codec-support": "1.0.0",
        },
        bundleDependencies: ["fixture-codec", "codec-support"],
      };
      for (const relative of ["extensions/demo", "dist/extensions/demo"]) {
        fs.writeFileSync(
          path.join(sourceDir, relative, "package.json"),
          JSON.stringify({
            ...selectedManifest,
            openclaw: {
              ...selectedManifest.openclaw,
              extensions: [relative.startsWith("dist/") ? "./index.js" : "./index.ts"],
            },
          }),
        );
      }
      fs.mkdirSync(path.join(codecRoot, "src/node_modules/internal"), { recursive: true });
      fs.mkdirSync(supportRoot);
      fs.mkdirSync(path.join(pluginRoot, "node_modules"), { recursive: true });
      const codecManifest = JSON.stringify({
        name: "fixture-codec",
        version: "1.0.0",
        main: "src/index.cjs",
        dependencies: { "codec-support": "1.0.0" },
        optionalDependencies: { "unavailable-platform-codec": "1.0.0" },
      });
      fs.writeFileSync(path.join(codecRoot, "package.json"), codecManifest);
      fs.writeFileSync(
        path.join(codecRoot, "src/index.cjs"),
        'module.exports = require("internal");',
      );
      fs.writeFileSync(
        path.join(codecRoot, "src/node_modules/internal/index.js"),
        'module.exports = "patched:" + require("codec-support").value;',
      );
      fs.writeFileSync(
        path.join(supportRoot, "package.json"),
        JSON.stringify({
          name: "codec-support",
          version: "1.0.0",
          main: "index.cjs",
          dependencies: { "fixture-codec": "1.0.0" },
        }),
      );
      fs.writeFileSync(
        path.join(supportRoot, "index.cjs"),
        'exports.value = require.resolve("fixture-codec").endsWith(require("node:path").join("src", "index.cjs")) ? "ready" : "wrong";',
      );
      const codecLink = path.join(pluginRoot, "node_modules/fixture-codec");
      fs.symlinkSync(codecRoot, codecLink, "junction");
      fs.symlinkSync(supportRoot, path.join(pluginRoot, "node_modules/codec-support"), "junction");
      if (rootDecoy) {
        // An ordinary root dependency must not replace the plugin's patched bytes.
        const decoy = path.join(sourceDir, "node_modules/fixture-codec");
        fs.mkdirSync(decoy);
        fs.writeFileSync(
          path.join(decoy, "package.json"),
          JSON.stringify({ name: "fixture-codec", version: "1.0.0", main: "index.cjs" }),
        );
        fs.writeFileSync(path.join(decoy, "index.cjs"), 'module.exports = "unpatched";');
        fs.linkSync(path.join(decoy, "index.cjs"), path.join(codecStore, "cached-index.cjs"));
      }
      const originalLink = fs.readlinkSync(codecLink);
      const tarball = await packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...skipMetadataLifecycle,
        pnpmPack,
        bundlePlugins: ["demo"],
      });
      const extractDir = tempDirs.make("openclaw-plugin-codec-extract-");
      await tar.x({ file: tarball, cwd: extractDir });
      const packedRoot = path.join(extractDir, "package");
      const { createRequire } = await import("node:module");
      const requirePacked = createRequire(path.join(packedRoot, "package.json"));
      expect(requirePacked("fixture-codec")).toBe("patched:ready");
      expect(requirePacked("codec-support").value).toBe("ready");
      expect(fs.readlinkSync(codecLink)).toBe(originalLink);
      expect(fs.readFileSync(path.join(codecRoot, "package.json"), "utf8")).toBe(codecManifest);
      expect(
        fs.existsSync(
          path.join(
            packedRoot,
            "node_modules/fixture-codec/node_modules/unavailable-platform-codec",
          ),
        ),
      ).toBe(false);
    },
  );

  it("converges an existing same-version npm plugin onto the selected distribution", async () => {
    const { sourceDir, outputDir, files, pluginPackage } = createSelectedPluginPackageFixture();
    const selected = await packOpenClawPackageForDocker(sourceDir, outputDir, {
      ...skipMetadataLifecycle,
      bundlePlugins: ["demo"],
    });
    const extractDir = tempDirs.make("openclaw-selected-plugin-convergence-");
    await tar.x({ file: selected, cwd: extractDir });
    const pluginRoot = path.join(extractDir, "package/dist/extensions/demo");
    const packedPackage = JSON.parse(
      fs.readFileSync(path.join(pluginRoot, "package.json"), "utf8"),
    );
    const stateDir = tempDirs.make("openclaw-selected-plugin-state-");
    const managed = createManagedNpmPlugin({
      stateDir,
      id: "demo",
      packageName: pluginPackage.name,
      version: pluginPackage.version,
    });
    try {
      await writePersistedInstalledPluginIndex(
        createCurrentIndexWithNpmRecord({
          pluginId: "demo",
          packageName: pluginPackage.name,
          packageDir: managed.packageDir,
          version: pluginPackage.version,
        }),
        { stateDir },
      );
      await maybeRepairPluginRegistryState({
        stateDir,
        env: hermeticEnv({ OPENCLAW_STATE_DIR: stateDir }),
        config: { plugins: { allow: ["demo"], entries: { demo: { enabled: true } } } },
        candidates: [
          {
            idHint: "demo",
            rootDir: pluginRoot,
            source: path.join(pluginRoot, "index.js"),
            origin: "bundled",
            packageName: packedPackage.name,
            packageVersion: packedPackage.version,
            packageManifest: packedPackage.openclaw,
          },
        ],
        prompter: { shouldRepair: true },
      });
      const repaired = await readRequiredPersistedInstalledPluginIndex(stateDir);
      expect(fs.existsSync(managed.packageDir)).toBe(false);
      expect(repaired.installRecords.demo).toBeUndefined();
      expect(repaired.plugins.find((plugin) => plugin.pluginId === "demo")).toMatchObject({
        origin: "bundled",
        rootDir: pluginRoot,
        enabled: true,
      });
      expect(
        fs.readFileSync(path.join(sourceDir, "dist/extensions/demo/package.json"), "utf8"),
      ).toBe(files["dist/extensions/demo/package.json"]);
    } finally {
      // Windows requires worker and native SQLite handles closed before directory cleanup.
      await closeOpenClawStateDatabaseByPathAsync(
        resolveInstalledPluginIndexStorePath({ stateDir }),
      );
    }
  });

  it.each([
    { linkedDependencies: false, runtimeExtension: ".js" },
    { linkedDependencies: true, runtimeExtension: ".js" },
    { linkedDependencies: false, runtimeExtension: ".mjs" },
  ])(
    "packs explicitly selected plugin runtime and dependencies without changing the ordinary package ($runtimeExtension, linked dependencies=$linkedDependencies)",
    async ({ linkedDependencies, runtimeExtension }) => {
      const { sourceDir, outputDir, files } = createSelectedPluginPackageFixture(runtimeExtension);
      if (linkedDependencies) {
        const builtDependency = path.join(
          sourceDir,
          "dist/extensions/demo/node_modules/host-native",
        );
        const sourceDependency = path.join(sourceDir, "extensions/demo/node_modules/host-native");
        fs.mkdirSync(path.dirname(sourceDependency), { recursive: true });
        fs.renameSync(builtDependency, sourceDependency);
        fs.symlinkSync(sourceDependency, builtDependency, "junction");
      }
      const inventoryPath = path.join(sourceDir, "dist/postinstall-inventory.json");
      const contentInventoryPath = path.join(
        sourceDir,
        PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH,
      );
      await writePackageDistInventoryForPublish(sourceDir);
      const originalContentInventory = fs.readFileSync(contentInventoryPath);
      const options = {
        ...skipMetadataLifecycle,
      };
      const selected = await packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...options,
        bundlePlugins: ["demo"],
      });
      const extractDir = tempDirs.make("openclaw-selected-plugin-extract-");
      await tar.x({ file: selected, cwd: extractDir });
      const packedRoot = path.join(extractDir, "package");
      expect(fs.readFileSync(path.join(packedRoot, ".openclaw-lifecycle-pending"), "utf8")).toBe(
        "pending\n",
      );
      expect(
        fs.existsSync(path.join(packedRoot, `dist/extensions/demo/index${runtimeExtension}`)),
      ).toBe(true);
      expect(fs.existsSync(path.join(packedRoot, "dist/shared-runtime.js"))).toBe(true);
      expect(fs.existsSync(path.join(packedRoot, "dist/extensions/other/index.js"))).toBe(false);
      expect(fs.existsSync(path.join(packedRoot, "dist/extensions/demo/node_modules"))).toBe(false);
      expect(
        JSON.parse(fs.readFileSync(path.join(packedRoot, "package.json"), "utf8")),
      ).toMatchObject({
        dependencies: { shared: "1.0.0", native: "2.0.0" },
        optionalDependencies: { optional: "3.0.0" },
      });
      expect(
        JSON.parse(
          fs.readFileSync(path.join(packedRoot, "dist/postinstall-inventory.json"), "utf8"),
        ),
      ).toContain(`dist/extensions/demo/index${runtimeExtension}`);
      expect(fs.readFileSync(path.join(sourceDir, "package.json"), "utf8")).toBe(
        files["package.json"],
      );
      expect(JSON.parse(fs.readFileSync(inventoryPath, "utf8"))).toEqual([
        PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH,
        "dist/shared-runtime.js",
      ]);
      expect(fs.existsSync(path.join(sourceDir, ".openclaw-lifecycle-pending"))).toBe(false);
      expect(fs.readFileSync(contentInventoryPath)).toEqual(originalContentInventory);

      const ordinary = await packOpenClawPackageForDocker(sourceDir, outputDir, options);
      const ordinaryEntries: string[] = [];
      await tar.t({ file: ordinary, onentry: (entry) => ordinaryEntries.push(entry.path) });
      expect(ordinaryEntries).toContain("package/.openclaw-lifecycle-pending");
      expect(
        ordinaryEntries.some((entry) => entry.startsWith("package/dist/extensions/demo/")),
      ).toBe(false);
    },
  );
  it.runIf(process.platform === "win32")(
    "runs npm through the toolchain-local runner on Windows",
    async () => {
      const output = await runCommandForTest("npm", ["--version"], process.cwd(), {
        captureStdout: true,
        timeoutMs: 30_000,
      });

      expect(output.trim()).toMatch(/^\d+\.\d+\.\d+$/u);
    },
  );

  it.skipIf(process.platform === "win32").each(["pnpm", "corepack"])(
    "resolves pnpm from POSIX PATH through %s without inheriting another runner",
    async (tool) => {
      const tempDir = tempDirs.make("openclaw-package-corepack-runner-");
      const bin = path.join(tempDir, "bin");
      const inherited = path.join(tempDir, "inherited", "pnpm");
      fs.mkdirSync(bin);
      fs.mkdirSync(path.dirname(inherited));
      fs.symlinkSync(process.execPath, inherited);
      // Reuse the running interpreter instead of executing a newly created script.
      // Its input filename records the Corepack prefix as part of the actual argv.
      fs.symlinkSync(process.execPath, path.join(bin, tool));
      for (const entry of ["pnpm", "probe"]) {
        fs.writeFileSync(
          path.join(tempDir, entry),
          "console.log(JSON.stringify({ command: process.argv0, args: [require('node:path').basename(process.argv[1]), ...process.argv.slice(2)] }));\n",
        );
      }
      const output = await runCommandForTest("pnpm", ["probe", "value with spaces"], tempDir, {
        captureStdout: true,
        env: { ...process.env, PATH: bin, npm_execpath: inherited },
        timeoutMs: 30_000,
      });
      const prefix = tool === "corepack" ? ["pnpm"] : [];
      const result = JSON.parse(output) as { command: string; args: string[] };
      expect(path.basename(result.command)).toBe(tool);
      expect(result.command).not.toBe(inherited);
      expect(result.args).toEqual([...prefix, "probe", "value with spaces"]);
    },
  );

  it.runIf(process.platform === "win32")(
    "runs pnpm.cmd through the portable runner on Windows",
    async () => {
      const tempDir = tempDirs.make("openclaw-package-pnpm-runner-");
      fs.writeFileSync(
        path.join(tempDir, "pnpm.cmd"),
        '@echo off\r\nif "%~1"=="probe" echo package-pnpm-runner-ok\r\n',
      );
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === "PATH" || key.toUpperCase() === "PATHEXT") {
          delete env[key];
        }
      }
      env.PATH = tempDir;
      env.PATHEXT = ".CMD";
      env.npm_execpath = "";

      const output = await runCommandForTest("pnpm", ["probe"], tempDir, {
        captureStdout: true,
        env,
        timeoutMs: 30_000,
      });

      expect(output.trim()).toBe("package-pnpm-runner-ok");
    },
  );

  it.runIf(process.platform === "win32")(
    "kills pnpm.cmd descendants when the package command times out",
    async ({ signal }) => {
      const tempDir = tempDirs.make("openclaw-package-pnpm-timeout-");
      const childPidPath = path.join(tempDir, "child.pid");
      const childScriptPath = path.join(tempDir, "child.cjs");
      fs.writeFileSync(
        childScriptPath,
        [
          "const fs = require('node:fs');",
          "const pidPath = process.env.OPENCLAW_TEST_CHILD_PID;",
          "fs.writeFileSync(pidPath + '.tmp', String(process.pid));",
          "fs.renameSync(pidPath + '.tmp', pidPath);",
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tempDir, "pnpm.cmd"),
        `@echo off\r\n"${process.execPath}" "${childScriptPath}"\r\n`,
      );
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === "PATH" || key.toUpperCase() === "PATHEXT") {
          delete env[key];
        }
      }
      env.PATH = tempDir;
      env.PATHEXT = ".CMD";
      env.npm_execpath = "";
      env.OPENCLAW_TEST_CHILD_PID = childPidPath;

      let childPid = 0;
      const readiness = fs.watch(tempDir);
      try {
        await expectCommandTimeoutAfterReady(
          () =>
            runCommandForTest("pnpm", ["probe"], tempDir, {
              env,
              killAfterMs: 25,
              timeoutMs: 500,
            }),
          async (commandEnded) => {
            const readinessSignal = AbortSignal.any([signal, commandEnded]);
            while (!fs.existsSync(childPidPath)) {
              await once(readiness, "change", { signal: readinessSignal });
            }
            childPid = Number(fs.readFileSync(childPidPath, "utf8"));
            expect(Number.isSafeInteger(childPid) && childPid > 0).toBe(true);
          },
        );
        await waitForWindowsChildDeath(childPid, 2_000);
      } finally {
        readiness.close();
        if (childPid && isProcessAlive(childPid)) {
          process.kill(childPid, "SIGKILL");
          await waitForDead(childPid, AbortSignal.timeout(2_000));
        }
      }
    },
  );

  it.each([
    { failure: "missing-entry", metadata: {} },
    { failure: "missing-worker", metadata: {} },
    { failure: "stale-metadata", metadata: { version: "2026.7.1" } },
    { failure: "stale-peer-dependencies", metadata: { peerDependencies: { missing: "1.0.0" } } },
    { failure: "stale-peer-meta", metadata: { peerDependenciesMeta: {} } },
  ])("rejects $failure in a selected built plugin", async ({ failure, metadata }) => {
    const { sourceDir, outputDir, files, pluginPackage } = createSelectedPluginPackageFixture();
    if (failure === "missing-entry" || failure === "missing-worker") {
      fs.rmSync(
        path.join(
          sourceDir,
          `dist/extensions/demo/${failure === "missing-worker" ? "worker" : "index"}.js`,
        ),
      );
    } else {
      fs.writeFileSync(
        path.join(sourceDir, "dist/extensions/demo/package.json"),
        JSON.stringify({ ...pluginPackage, ...metadata }),
      );
    }
    const runCaptureImpl = vi.fn(async () => {
      throw new Error("unexpected pack");
    });
    await expect(
      packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...skipMetadataLifecycle,
        prepareBundledAiRuntime: skipBundledAiRuntime,
        bundlePlugins: ["demo"],
        runCaptureImpl,
      }),
    ).rejects.toThrow(failure.startsWith("missing-") ? /ENOENT/ : /does not match source metadata/);
    expect(runCaptureImpl).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(sourceDir, "package.json"), "utf8")).toBe(
      files["package.json"],
    );
  });

  it.each([
    { id: "../outside", error: /invalid plugin id/ },
    { id: "missing", error: /unknown plugin id/ },
    { id: "demo,other", error: /unknown plugin id/ },
  ])("rejects invalid selected plugin $id before packing", async ({ id, error }) => {
    const { sourceDir, outputDir, files } = createSelectedPluginPackageFixture();
    const runCaptureImpl = vi.fn();
    await expect(
      packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...skipMetadataLifecycle,
        bundlePlugins: [id],
        runCaptureImpl,
      }),
    ).rejects.toThrow(error);
    expect(runCaptureImpl).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(sourceDir, "package.json"), "utf8")).toBe(
      files["package.json"],
    );
  });

  it.each([
    { spec: "2.0.0", error: /must declare shared@2.0.0/ },
    { spec: "^1.0.0", error: /requires an exact dependency pin/ },
  ])(
    "rejects selected plugin dependency $spec without resolving a replacement",
    async ({ spec, error }) => {
      const { sourceDir, outputDir, files, pluginPackage } = createSelectedPluginPackageFixture();
      for (const prefix of ["extensions", "dist/extensions"]) {
        const packagePath = path.join(sourceDir, prefix, "demo/package.json");
        const metadata: typeof pluginPackage = JSON.parse(fs.readFileSync(packagePath, "utf8"));
        metadata.dependencies.shared = spec;
        fs.writeFileSync(packagePath, JSON.stringify(metadata));
      }
      await expect(
        packOpenClawPackageForDocker(sourceDir, outputDir, {
          ...skipMetadataLifecycle,
          bundlePlugins: ["demo"],
        }),
      ).rejects.toThrow(error);
      expect(fs.readFileSync(path.join(sourceDir, "package.json"), "utf8")).toBe(
        files["package.json"],
      );
      expect(
        JSON.parse(
          fs.readFileSync(path.join(sourceDir, "dist/postinstall-inventory.json"), "utf8"),
        ),
      ).toEqual([PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH, "dist/shared-runtime.js"]);
    },
  );

  it("restores selected package metadata and inventory after npm pack fails", async () => {
    const { sourceDir, outputDir, files } = createSelectedPluginPackageFixture();
    const contentInventoryPath = path.join(sourceDir, PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH);
    await writePackageDistInventoryForPublish(sourceDir);
    const originalContentInventory = fs.readFileSync(contentInventoryPath);
    const runCaptureImpl = vi.fn(async () => {
      throw new Error("pack rejected");
    });
    await expect(
      packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...skipMetadataLifecycle,
        bundlePlugins: ["demo"],
        runCaptureImpl,
      }),
    ).rejects.toThrow("pack rejected");
    expect(runCaptureImpl).toHaveBeenCalledOnce();
    expect(fs.readFileSync(path.join(sourceDir, "package.json"), "utf8")).toBe(
      files["package.json"],
    );
    expect(fs.readFileSync(path.join(sourceDir, "dist/extensions/demo/package.json"), "utf8")).toBe(
      files["dist/extensions/demo/package.json"],
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(sourceDir, "dist/postinstall-inventory.json"), "utf8")),
    ).toEqual([PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH, "dist/shared-runtime.js"]);
    expect(fs.existsSync(path.join(sourceDir, "dist/openclaw-install-guard"))).toBe(false);
    expect(fs.existsSync(path.join(sourceDir, ".openclaw-lifecycle-pending"))).toBe(false);
    expect(fs.readFileSync(contentInventoryPath)).toEqual(originalContentInventory);
  });

  it.each(["preparation", "cleanup"] as const)(
    "retains the package receipt when selected metadata cannot be restored after %s",
    async (failurePhase) => {
      const { sourceDir, outputDir, files } = createSelectedPluginPackageFixture();
      fs.mkdirSync(path.join(sourceDir, "docs"));
      fs.writeFileSync(path.join(sourceDir, "docs/page.md"), "# Package docs\n");
      const pluginPath = path.join(sourceDir, "dist/extensions/demo/package.json");
      const inventoryPath = path.join(sourceDir, PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH);
      const receiptPath = path.join(sourceDir, ".artifacts/package-docs-map/receipt.json");
      const restoreError = new Error("selected metadata restoration failed");
      const originalWrite = fs.promises.writeFile.bind(fs.promises);
      const write = vi
        .spyOn(fs.promises, "writeFile")
        .mockImplementation(async (target, data, options) => {
          if (
            target === pluginPath &&
            Buffer.isBuffer(data) &&
            data.equals(Buffer.from(files["dist/extensions/demo/package.json"]))
          ) {
            throw restoreError;
          }
          if (
            failurePhase === "preparation" &&
            target === inventoryPath &&
            JSON.parse(fs.readFileSync(pluginPath, "utf8")).openclaw.build.bundledDist === true
          ) {
            throw new Error("selected inventory preparation failed");
          }
          return originalWrite(target, data, options);
        });
      try {
        await expect(
          packOpenClawPackageForDocker(sourceDir, outputDir, {
            ...skipTarballModeNormalization,
            prepareDocsMap: preparePackageDocsMap,
            restoreDocsMap: restorePackageDocsMap,
            prepareChangelog: async () => {},
            restoreChangelog: async () => {},
            bundlePlugins: ["demo"],
            runCaptureImpl: async () => {
              fs.writeFileSync(path.join(outputDir, "openclaw-2026.8.1.tgz"), "package");
              return "openclaw-2026.8.1.tgz\n";
            },
          }),
        ).rejects.toThrow();
        expect(fs.existsSync(receiptPath)).toBe(true);
        await expect(preparePackageDocsMap(sourceDir)).rejects.toMatchObject({
          code: "PACKAGE_DOCS_MAP_ACTIVE",
        });
      } finally {
        write.mockRestore();
      }
    },
  );

  it("loads from a trusted harness checkout without installed dependencies", async ({ signal }) => {
    const tempRoot = tempDirs.make("openclaw-package-harness-");
    let child: ReturnType<typeof spawn> | undefined;
    const copiedFiles = [
      ...collectPackageRootModules([
        "cli-invocation.mjs",
        "runtime-process-bootstrap.generated.mjs",
      ]),
      "packages/normalization-core/src/number-coercion.ts",
      "packages/normalization-core/src/string-coerce.ts",
      "scripts/package-openclaw-for-docker.mts",
      "scripts/package-changelog.mjs",
      "scripts/package-docs-map.mjs",
      "scripts/package-source-dependencies.mjs",
      "scripts/docs-list.js",
      "scripts/npm-runner.mts",
      "scripts/pnpm-runner.mts",
      "scripts/windows-cmd-helpers.mjs",
      "scripts/lib/arg-utils.runtime.mjs",
      "scripts/lib/bundled-plugin-build-entries.mjs",
      "scripts/lib/bundled-plugin-paths.mjs",
      "scripts/lib/check-limits.mts",
      "scripts/lib/release-context.mjs",
      "scripts/lib/release-version.mjs",
      "scripts/lib/error-format.mts",
      "scripts/lib/managed-child-process.mts",
      "scripts/lib/managed-cleanup-handoff.mts",
      "scripts/lib/vitest-resource-ownership.mts",
      "scripts/lib/npm-json-output.mts",
      "scripts/lib/optional-bundled-clusters.mjs",
      "scripts/lib/output-root-guard.mjs",
      "scripts/lib/package-lifecycle-marker.mjs",
      "scripts/lib/packed-openclaw-tarballs.mts",
      "scripts/lib/record-shared.mjs",
      "scripts/lib/release-changelog.mjs",
      "scripts/lib/release-context.mjs",
      "scripts/lib/release-notes-compaction.mjs",
      "scripts/lib/release-version.mjs",
      "scripts/lib/root-package-bundled-plugin-excludes.mjs",
      "scripts/lib/windows-taskkill.mjs",
      "src/infra/npm-command.ts",
      "src/infra/runtime-process-dependency-manifest.ts",
      "src/infra/runtime-process-dependency-url.ts",
      "src/infra/runtime-process-manifest.ts",
      "src/shared/non-packaged-plugin-dirs.ts",
    ];
    try {
      for (const relativePath of copiedFiles) {
        const target = path.join(tempRoot, relativePath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(relativePath, target);
      }
      const launched = spawn(
        process.execPath,
        [
          "--import",
          tsxImport,
          path.join(tempRoot, "scripts/package-openclaw-for-docker.mts"),
          "--invalid",
        ],
        { cwd: tempRoot, signal, stdio: ["ignore", "ignore", "pipe"] },
      );
      child = launched;
      const result = await new Promise<{ status: number | null; stderr: string }>(
        (resolve, reject) => {
          let stderr = "";
          launched.stderr.on("data", (chunk) => {
            stderr += String(chunk);
          });
          launched.on("error", reject);
          launched.on("close", (status) => resolve({ status, stderr }));
        },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("unknown argument: --invalid");
      expect(result.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
    } finally {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill("SIGKILL");
        await closed;
      }
      fs.rmSync(tempRoot, { force: true, recursive: true });
    }
  });

  it("writes inventory for a frozen source checkout without the trusted helper", async () => {
    const sourceDir = tempDirs.make("openclaw-package-frozen-source-");
    fs.mkdirSync(path.join(sourceDir, "dist"), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, "node_modules", "tsx"), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "package.json"), '{"name":"openclaw"}\n');
    fs.writeFileSync(
      path.join(sourceDir, "node_modules", "tsx", "package.json"),
      '{"name":"tsx","exports":"./loader.mjs","type":"module"}\n',
    );
    fs.writeFileSync(path.join(sourceDir, "node_modules", "tsx", "loader.mjs"), "export {};\n");
    fs.writeFileSync(path.join(sourceDir, "dist", "entry.js"), "export {};\n");
    fs.writeFileSync(path.join(sourceDir, "dist", "not-in-frozen-inventory.js"), "export {};\n");
    fs.writeFileSync(
      path.join(sourceDir, "scripts", "write-package-dist-inventory.ts"),
      [
        'import fs from "node:fs";',
        'fs.writeFileSync("dist/postinstall-inventory.json", JSON.stringify(["dist/entry.js"]));',
      ].join("\n"),
    );

    await writePackageInventoryForDocker(
      sourceDir,
      async (command: string, args: string[], cwd: string) => {
        expect({ command, cwd }).toEqual({ command: "node", cwd: sourceDir });
        expect(args).toEqual([
          "--import",
          pathToFileURL(fs.realpathSync(path.join(sourceDir, "node_modules", "tsx", "loader.mjs")))
            .href,
          path.join(sourceDir, "scripts", "write-package-dist-inventory.ts"),
        ]);
        await runCommandForTest(command, args, cwd);
      },
    );

    expect(
      JSON.parse(
        fs.readFileSync(path.join(sourceDir, "dist", "postinstall-inventory.json"), "utf8"),
      ),
    ).toEqual(["dist/entry.js"]);
    expect(fs.existsSync(path.join(sourceDir, "scripts", "lib", "package-dist-inventory.ts"))).toBe(
      false,
    );
  });

  it("rejects pnpm pack with npm metadata output", () => {
    expect(parseArgs(["--pnpm-pack"]).pnpmPack).toBe(true);
    expect(() => parseArgs(["--pnpm-pack", "--pack-json", "pack.json"])).toThrow(
      "--pack-json cannot be combined with --pnpm-pack",
    );
  });

  it("rejects package artifact output names that escape the output directory", () => {
    for (const outputName of [
      "../openclaw-current.tgz",
      "nested/openclaw-current.tgz",
      "openclaw-current.zip",
      ".openclaw-current.tgz",
    ]) {
      expect(() => parseArgs(["--output-name", outputName])).toThrow(
        `--output-name must be a tarball filename, not a path: ${outputName}`,
      );
    }

    expect(parseArgs(["--output-name", "openclaw-current.tar.gz"]).outputName).toBe(
      "openclaw-current.tar.gz",
    );
  });

  it.each([
    { mode: "public", args: [], inheritedSkipDts: "1", expectedSkipDts: "0" },
    {
      mode: "private runtime-only",
      args: ["--runtime-only"],
      inheritedSkipDts: "0",
      expectedSkipDts: "1",
    },
  ])(
    "uses the source build entrypoint for $mode packages",
    async ({ args: packageArgs, inheritedSkipDts, expectedSkipDts }) => {
      const sourceDir = tempDirs.make("openclaw-package-build-source-");
      const calls: Array<{
        command: string;
        args: string[];
        cwd: string;
        noPnpm: string | undefined;
        packageExtensions: string | undefined;
        dockerBuildExtensions: string | undefined;
        internalDockerBuildPluginIds: string | undefined;
        privateQa: string | undefined;
        skipDts: string | undefined;
        timeoutMs: number | undefined;
      }> = [];
      const previousTimeout = process.env.OPENCLAW_DOCKER_PACKAGE_BUILD_TIMEOUT_MS;
      const previousSkipDts = process.env.OPENCLAW_RUN_NODE_SKIP_DTS_BUILD;
      const previousPackageExtensions = process.env.OPENCLAW_EXTENSIONS;
      const previousDockerBuildExtensions = process.env.OPENCLAW_DOCKER_BUILD_EXTENSIONS;
      const previousInternalPluginIds = process.env[DOCKER_SELECTED_PLUGIN_BUILD_IDS_ENV];
      const previousPrivateQa = process.env.OPENCLAW_BUILD_PRIVATE_QA;
      process.env.OPENCLAW_DOCKER_PACKAGE_BUILD_TIMEOUT_MS = "1234";
      process.env.OPENCLAW_RUN_NODE_SKIP_DTS_BUILD = inheritedSkipDts;
      process.env.OPENCLAW_EXTENSIONS = "clickclack";
      process.env.OPENCLAW_DOCKER_BUILD_EXTENSIONS = "slack";
      process.env[DOCKER_SELECTED_PLUGIN_BUILD_IDS_ENV] = "msteams";
      process.env.OPENCLAW_BUILD_PRIVATE_QA = "1";

      try {
        await buildPackageArtifacts(sourceDir, {
          runtimeOnly: parseArgs(packageArgs).runtimeOnly,
          runImpl: async (
            command: string,
            args: string[],
            cwd: string,
            options: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
          ) => {
            calls.push({
              command,
              args,
              cwd,
              noPnpm: options.env?.OPENCLAW_BUILD_ALL_NO_PNPM,
              packageExtensions: options.env?.OPENCLAW_EXTENSIONS,
              dockerBuildExtensions: options.env?.OPENCLAW_DOCKER_BUILD_EXTENSIONS,
              internalDockerBuildPluginIds: options.env?.[DOCKER_SELECTED_PLUGIN_BUILD_IDS_ENV],
              privateQa: options.env?.OPENCLAW_BUILD_PRIVATE_QA,
              skipDts: options.env?.OPENCLAW_RUN_NODE_SKIP_DTS_BUILD,
              timeoutMs: options.timeoutMs,
            });
          },
        });
      } finally {
        if (previousTimeout === undefined) {
          delete process.env.OPENCLAW_DOCKER_PACKAGE_BUILD_TIMEOUT_MS;
        } else {
          process.env.OPENCLAW_DOCKER_PACKAGE_BUILD_TIMEOUT_MS = previousTimeout;
        }
        if (previousSkipDts === undefined) {
          delete process.env.OPENCLAW_RUN_NODE_SKIP_DTS_BUILD;
        } else {
          process.env.OPENCLAW_RUN_NODE_SKIP_DTS_BUILD = previousSkipDts;
        }
        for (const [envName, previousValue] of [
          ["OPENCLAW_EXTENSIONS", previousPackageExtensions],
          ["OPENCLAW_DOCKER_BUILD_EXTENSIONS", previousDockerBuildExtensions],
          [DOCKER_SELECTED_PLUGIN_BUILD_IDS_ENV, previousInternalPluginIds],
          ["OPENCLAW_BUILD_PRIVATE_QA", previousPrivateQa],
        ] as const) {
          if (previousValue === undefined) {
            delete process.env[envName];
          } else {
            process.env[envName] = previousValue;
          }
        }
      }

      expect(calls).toEqual([
        {
          command: "pnpm",
          args: ["run", "build"],
          cwd: sourceDir,
          dockerBuildExtensions: undefined,
          internalDockerBuildPluginIds: undefined,
          noPnpm: "1",
          packageExtensions: undefined,
          privateQa: undefined,
          skipDts: expectedSkipDts,
          timeoutMs: 1234,
        },
      ]);
    },
  );

  it("keeps root package exclusions in parity with reused private QA build inventory", async () => {
    const sourceDir = createPackageSourceFixture("openclaw-package-qa-exclusions-source-");
    const outputDir = tempDirs.make("openclaw-package-qa-exclusions-output-");
    const { files, version } = JSON.parse(
      fs.readFileSync(new URL("../../../../package.json", import.meta.url), "utf8"),
    ) as { files: string[]; version: string };
    fs.writeFileSync(
      path.join(sourceDir, "package.json"),
      JSON.stringify({ name: "openclaw", version, files }),
    );
    const publicFiles = ["dist/index.js", "dist/runtime-PUBLIC.mjs"];
    const privateFiles = ["dist/qa-runtime-PRIVATE.js", "dist/qa-runtime-PRIVATE.mjs"];
    fs.mkdirSync(path.join(sourceDir, "dist"));
    for (const file of [...publicFiles, ...privateFiles]) {
      fs.writeFileSync(path.join(sourceDir, file), "export {};\n");
    }

    // Reuse prepared outputs, as --skip-build does; npm owns the root files policy.
    const tarball = await packOpenClawPackageForDocker(sourceDir, outputDir, {
      ...skipMetadataLifecycle,
    });
    const extractDir = tempDirs.make("openclaw-package-qa-exclusions-extract-");
    await tar.x({ file: tarball, cwd: extractDir });
    const packedDist = path.join(extractDir, "package/dist");
    const inventory = JSON.parse(
      fs.readFileSync(path.join(packedDist, "postinstall-inventory.json"), "utf8"),
    ) as string[];
    const packagedFiles = fs
      .readdirSync(packedDist)
      .map((file) => `dist/${file}`)
      .toSorted();

    expect(inventory).toEqual(
      [...publicFiles, PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH].toSorted(),
    );
    expect(packagedFiles).toEqual(
      [
        ...publicFiles,
        PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH,
        "dist/postinstall-inventory.json",
      ].toSorted(),
    );
  });

  it("omits stale hashed dist output when frozen sources expose only their own build", async () => {
    const sourceDir = createPackageSourceFixture("openclaw-package-clean-dist-source-");
    const outputDir = tempDirs.make("openclaw-package-clean-dist-output-");
    const stalePath = path.join(sourceDir, "dist", "runtime-OLDHASH.js");
    fs.mkdirSync(path.dirname(stalePath));
    fs.writeFileSync(stalePath, "export const stale = true;\n");
    fs.writeFileSync(
      path.join(sourceDir, "package.json"),
      `${JSON.stringify(
        {
          files: ["dist"],
          name: "openclaw",
          scripts: {
            build:
              "node -e \"const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.js','export {};\\n')\"",
          },
          version: "2026.4.25",
        },
        null,
        2,
      )}\n`,
    );

    await buildPackageArtifacts(sourceDir);
    const tarball = await packOpenClawPackageForDocker(sourceDir, outputDir, {
      ...skipMetadataLifecycle,
    });
    const entries: string[] = [];
    await tar.t({
      file: tarball,
      onentry: (entry) => entries.push(entry.path),
    });

    expect(entries).toContain("package/dist/index.js");
    expect(entries).not.toContain("package/dist/runtime-OLDHASH.js");
  });

  it.each([false, true])(
    "packs hardlinked bundled assets as regular files (pnpm=%s)",
    async (pnpmPack) => {
      const sourceDir = createPackageSourceFixture("openclaw-package-hardlinks-source-");
      const outputDir = tempDirs.make("openclaw-package-hardlinks-output-");
      const bundleDir = path.join(sourceDir, "node_modules/fixture-bundle");
      fs.mkdirSync(bundleDir);
      fs.mkdirSync(path.join(sourceDir, "dist"));
      fs.writeFileSync(path.join(sourceDir, "dist/index.js"), "export {};\n");
      fs.writeFileSync(
        path.join(sourceDir, "package.json"),
        JSON.stringify({
          name: "openclaw",
          version: "2026.8.26",
          files: ["dist"],
          dependencies: { "fixture-bundle": "1.0.0" },
          bundleDependencies: ["fixture-bundle"],
        }),
      );
      fs.writeFileSync(
        path.join(bundleDir, "package.json"),
        '{"name":"fixture-bundle","version":"1.0.0"}',
      );
      const contents = "body { color: red; }\n";
      const assets = ["original.css", "duplicate.css"] as const;
      fs.writeFileSync(path.join(bundleDir, assets[0]), contents);
      fs.linkSync(path.join(bundleDir, assets[0]), path.join(bundleDir, assets[1]));

      const tarball = await packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...skipDocsMapLifecycle,
        pnpmPack,
        prepareChangelog: async () => {},
        restoreChangelog: async () => {},
      });
      const types = new Map<string, string>();
      await tar.t({ file: tarball, onentry: (entry) => types.set(entry.path, entry.type) });
      const extracted = tempDirs.make("openclaw-package-hardlinks-extracted-");
      await tar.x({ file: tarball, cwd: extracted });
      for (const asset of assets) {
        const relativePath = `package/node_modules/fixture-bundle/${asset}`;
        expect(types.get(relativePath)).toBe("File");
        expect(fs.readFileSync(path.join(extracted, relativePath), "utf8")).toBe(contents);
        expect(fs.statSync(path.join(bundleDir, asset)).nlink).toBe(2);
      }
    },
  );

  it.skipIf(process.platform === "win32").each([false, true])(
    "reports portable artifacts from owner-only sources (pnpm=%s)",
    async (pnpmPack) => {
      const sourceDir = createPackageSourceFixture("openclaw-package-modes-source-");
      const outputDir = tempDirs.make("openclaw-package-modes-output-");
      const distDir = path.join(sourceDir, "dist");
      // A restrictive-umask build host leaves owner-only sources on disk;
      // npm pack copies these modes verbatim into the tarball.
      fs.mkdirSync(distDir, { mode: 0o700 });
      fs.writeFileSync(path.join(distDir, "index.js"), "export {};\n", { mode: 0o600 });
      fs.writeFileSync(path.join(sourceDir, "openclaw.mjs"), "#!/usr/bin/env node\n", {
        mode: 0o700,
      });
      fs.writeFileSync(
        path.join(sourceDir, "package.json"),
        `${JSON.stringify({
          bin: { openclaw: "openclaw.mjs" },
          files: ["dist", "openclaw.mjs"],
          name: "openclaw",
          packageManager: JSON.parse(fs.readFileSync("package.json", "utf8")).packageManager,
          version: "2026.8.26",
        })}\n`,
      );

      const callerNpmCache = tempDirs.make("openclaw-package-modes-npm-cache-");
      let packedBytes: Buffer | undefined;
      const tarball = await withEnvAsync(
        {
          npm_config_cache: callerNpmCache,
          npm_config_json: "true",
          // Keep each real packaging child inside this test's budget, so a stalled
          // child fails through the owner's timeout and process-group teardown.
          OPENCLAW_DOCKER_PACKAGE_INVENTORY_TIMEOUT_MS: "20000",
          OPENCLAW_DOCKER_PACKAGE_PACK_TIMEOUT_MS: "20000",
        },
        async () =>
          packOpenClawPackageForDocker(sourceDir, outputDir, {
            ...skipDocsMapLifecycle,
            outputName: "openclaw-current.tgz",
            ...(pnpmPack
              ? {
                  pnpmPack: true,
                  runCaptureImpl: async (...args: Parameters<typeof runCaptureForTest>) => {
                    const umask = process.umask(0o077);
                    try {
                      const output = await runCaptureForTest(...args);
                      packedBytes = fs.readFileSync(path.join(outputDir, "openclaw-2026.8.26.tgz"));
                      return output;
                    } finally {
                      process.umask(umask);
                    }
                  },
                }
              : { packJsonPath: path.join(outputDir, "pack.json") }),
            prepareBundledAiRuntime: skipBundledAiRuntime,
            prepareChangelog: async () => {},
            restoreChangelog: async () => {},
          }),
      );

      const entryModes = new Map<string, number>();
      const files: Array<{ path: string; size: number; mode: number }> = [];
      const bytes = fs.readFileSync(tarball);
      // ReadEntry drops unknown PAX fields, so inspect the raw header keys. Scan
      // the same streaming decompression pass that feeds the tar walk instead of
      // materializing a second full-size decompressed copy.
      const extendedAttributeHeaders = new Set<string>();
      const xattrScanCarry = 4096;
      let xattrCarry = "";
      const decompressedTarball = (async function* () {
        const source = Readable.from([bytes], { objectMode: false }).pipe(createGunzip());
        for await (const chunk of source) {
          const text = xattrCarry + (chunk as Buffer).toString("latin1");
          for (const match of text.matchAll(/(?:LIBARCHIVE|SCHILY)\.xattr\.[^=\n]+(?==)/gu)) {
            extendedAttributeHeaders.add(match[0]);
          }
          xattrCarry = text.slice(-xattrScanCarry);
          yield chunk as Uint8Array;
        }
      })();
      await tar.list({
        input: decompressedTarball,
        onEntry(entry) {
          const mode = (entry.mode ?? 0) & 0o777;
          entryModes.set(entry.path, mode);
          files.push({ path: entry.path.replace(/^package\//u, ""), size: entry.size, mode });
        },
      });
      expect([...extendedAttributeHeaders]).toEqual([]);
      expect(entryModes.get("package/dist/index.js")).toBe(0o644);
      expect(entryModes.get("package/openclaw.mjs")).toBe(0o755);
      expect(entryModes.get("package/package.json")).toBe(0o644);
      if (pnpmPack) {
        expect(bytes).toEqual(packedBytes);
        const installDir = tempDirs.make("openclaw-package-modes-installed-");
        await runCommandForTest(
          "npm",
          [
            "install",
            "--ignore-scripts",
            "--offline",
            "--no-audit",
            "--no-fund",
            "--package-lock=false",
            "--cache",
            callerNpmCache,
            "--prefix",
            installDir,
            tarball,
          ],
          sourceDir,
          { timeoutMs: 20_000 },
        );
        const installed = path.join(installDir, "node_modules/openclaw");
        expect(fs.readFileSync(path.join(installed, "dist/index.js"), "utf8")).toBe("export {};\n");
        expect(fs.statSync(path.join(installed, "dist")).mode & 0o555).toBe(0o555);
        expect(fs.statSync(path.join(installed, "openclaw.mjs")).mode & 0o555).toBe(0o555);
        expect(fs.readdirSync(outputDir)).toEqual(["openclaw-current.tgz"]);
        return;
      }
      const receipt = JSON.parse(fs.readFileSync(path.join(outputDir, "pack.json"), "utf8"));
      expect(receipt).toEqual([
        expect.objectContaining({
          filename: path.basename(tarball),
          size: bytes.length,
          shasum: createHash("sha1").update(bytes).digest("hex"),
          integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
          entryCount: files.length,
          files: expect.arrayContaining(files),
        }),
      ]);
      expect(receipt[0].files).toHaveLength(files.length);
      expect(fs.readdirSync(outputDir).toSorted()).toEqual(["openclaw-current.tgz", "pack.json"]);
      // Inspecting the final archive must not copy it into the caller's npm cache.
      const cachedArtifactCopies = listDirectoryTreeStrictSync(callerNpmCache)
        .map((walkEntry) => walkEntry.relativePath)
        .map((entry) => path.join(callerNpmCache, entry))
        .filter((entry) => fs.statSync(entry).isFile() && fs.readFileSync(entry).equals(bytes));
      expect(cachedArtifactCopies).toEqual([]);
    },
  );

  it("bundles and restores the separately packed AI runtime", async () => {
    const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-docker-ai-source-"));
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-docker-ai-output-"));
    const packageJsonPath = path.join(sourceDir, "package.json");
    const originalPackageJson = `${JSON.stringify(
      {
        dependencies: {
          "@openclaw/ai": "workspace:*",
          "dep-a": "workspace:1.2.3",
          "root-required": "2.0.0",
          "root-optional-peer": "3.0.0",
        },
        devDependencies: { "@openclaw/session-url-contract": "workspace:*" },
        files: ["dist"],
        name: "openclaw",
        version: "2026.6.17",
      },
      null,
      2,
    )}\n`;
    const installedAiPath = path.join(sourceDir, "node_modules", "@openclaw", "ai");
    const aiPackageJsonPath = path.join(sourceDir, "packages", "ai", "package.json");
    const originalAiPackageJson =
      '{"name":"@openclaw/ai","version":"2026.6.17","devDependencies":{"@openclaw/normalization-core":"workspace:*"}}\n';
    fs.mkdirSync(path.join(sourceDir, "packages", "ai"), { recursive: true });
    fs.writeFileSync(aiPackageJsonPath, originalAiPackageJson);
    fs.mkdirSync(installedAiPath, { recursive: true });
    fs.writeFileSync(path.join(installedAiPath, "original-marker"), "workspace package");
    fs.writeFileSync(packageJsonPath, originalPackageJson);

    try {
      const cleanup = await prepareBundledAiRuntimePackage(
        sourceDir,
        outputDir,
        async (command: string, args: string[], cwd: string) => {
          expect({ args, command, cwd }).toEqual({
            args: [
              "--dir",
              "packages/ai",
              "pack",
              "--loglevel=error",
              "--use-stderr",
              "--pack-destination",
              outputDir,
            ],
            command: "pnpm",
            cwd: sourceDir,
          });
          expect(
            JSON.parse(fs.readFileSync(aiPackageJsonPath, "utf8")).devDependencies,
          ).toBeUndefined();
          fs.writeFileSync(path.join(outputDir, "openclaw-ai-2026.6.17.tgz"), "ai package");
          return "";
        },
        {
          extractAiRuntime: async (_tarballPath: string, destination: string) => {
            fs.writeFileSync(
              path.join(destination, "package.json"),
              `${JSON.stringify({
                dependencies: {
                  "@openclaw/private-runtime": "0.0.0-private",
                  "dep-a": "1.2.3",
                },
                name: "@openclaw/ai",
                version: "2026.6.17",
                peerDependencies: {
                  "@opentelemetry/api": "^1.9.0",
                  "root-required": "^2.0.0",
                  "root-optional-peer": "^3.0.0",
                  retained: "1.0.0",
                },
                peerDependenciesMeta: {
                  "@opentelemetry/api": { optional: true },
                  "root-optional-peer": { optional: true },
                  retained: { optional: true },
                },
              })}\n`,
            );
            fs.writeFileSync(path.join(destination, "runtime.js"), "export {};\n");
          },
          prepareManifest: preparePackageManifest,
          restoreManifest: restorePackageManifest,
        },
      );

      expect(fs.readFileSync(aiPackageJsonPath, "utf8")).toBe(originalAiPackageJson);
      const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
        bundleDependencies: string[];
        dependencies: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      expect(packageJson.dependencies["@openclaw/ai"]).toBe("2026.6.17");
      expect(packageJson.dependencies["@openclaw/private-runtime"]).toBeUndefined();
      expect(packageJson.dependencies["dep-a"]).toBe("1.2.3");
      expect(packageJson.dependencies["root-required"]).toBe("2.0.0");
      expect(packageJson.dependencies["root-optional-peer"]).toBe("3.0.0");
      expect(packageJson.devDependencies?.["@openclaw/session-url-contract"]).toBe("workspace:*");
      expect(packageJson.bundleDependencies).toContain("@openclaw/ai");
      expect(fs.existsSync(path.join(installedAiPath, "original-marker"))).toBe(false);
      expect(fs.existsSync(path.join(installedAiPath, "runtime.js"))).toBe(true);
      const stagedAiPackageJson = JSON.parse(
        fs.readFileSync(path.join(installedAiPath, "package.json"), "utf8"),
      ) as {
        dependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        peerDependenciesMeta?: Record<string, { optional: boolean }>;
      };
      expect(stagedAiPackageJson.dependencies).toBeUndefined();
      expect(stagedAiPackageJson.peerDependencies).toEqual({ retained: "1.0.0" });
      expect(stagedAiPackageJson.peerDependenciesMeta).toEqual({ retained: { optional: true } });

      await cleanup();
      expect(fs.readFileSync(packageJsonPath, "utf8")).toBe(originalPackageJson);
      expect(fs.readFileSync(path.join(installedAiPath, "original-marker"), "utf8")).toBe(
        "workspace package",
      );
      expect(fs.existsSync(path.join(outputDir, "openclaw-ai-2026.6.17.tgz"))).toBe(false);
    } finally {
      fs.rmSync(sourceDir, { recursive: true, force: true });
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  async function interruptedAiFixture(prepareInChild = false) {
    const sourceDir = fs.realpathSync(tempDirs.make("openclaw-ai-recovery-source-"));
    const outputDir = fs.realpathSync(tempDirs.make("openclaw-ai-recovery-output-"));
    const packagePath = path.join(sourceDir, "package.json");
    const original =
      JSON.stringify({
        name: "openclaw",
        version: "2026.8.1",
        type: "module",
        dependencies: { "@openclaw/ai": "workspace:*", "dep-a": "workspace:1.2.3" },
        devDependencies: { "@openclaw/test": "workspace:*" },
      }) + "\n";
    fs.mkdirSync(path.join(sourceDir, "packages/ai"), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, "node_modules/@openclaw"), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, "docs"));
    fs.writeFileSync(path.join(sourceDir, "docs/docs_map.md"), "# Docs map\n");
    fs.writeFileSync(packagePath, original);
    const packedManifest =
      JSON.stringify({
        name: "@openclaw/ai",
        version: "2026.8.1",
        dependencies: { "dep-a": "1.2.3" },
      }) + "\n";
    fs.writeFileSync(path.join(sourceDir, "packages/ai/package.json"), packedManifest);
    fs.symlinkSync("../../packages/ai", path.join(sourceDir, "node_modules/@openclaw/ai"), "dir");
    await preparePackageDocsMap(sourceDir);
    await preparePackageManifest(sourceDir);
    const manifestReceipt = fs.readFileSync(
      path.join(sourceDir, ".artifacts/package-manifest/package.json.prepack-backup"),
      "utf8",
    );
    const archiveRoot = tempDirs.make("openclaw-ai-recovery-archive-");
    fs.mkdirSync(path.join(archiveRoot, "package"));
    fs.writeFileSync(path.join(archiveRoot, "package/package.json"), packedManifest);
    fs.writeFileSync(path.join(archiveRoot, "package/runtime.js"), "export {};\n");
    const tarball = path.join(outputDir, "openclaw-ai-2026.8.1.tgz");
    if (prepareInChild) {
      const owner = pathToFileURL(path.resolve("scripts/package-openclaw-for-docker.mts")).href;
      const script = `
        import { prepareBundledAiRuntimePackage } from ${JSON.stringify(owner)};
        import * as tar from ${JSON.stringify(import.meta.resolve("tar/raw"))};
        await prepareBundledAiRuntimePackage(${JSON.stringify(sourceDir)}, ${JSON.stringify(outputDir)}, async () => {
          await tar.create({ cwd: ${JSON.stringify(archiveRoot)}, file: ${JSON.stringify(tarball)}, gzip: true }, ["package"]);
          return "";
        }, { extractAiRuntime: async (file, destination) => {
          await tar.extract({ file, cwd: destination, strip: 1 });
        }});
      `;
      await runCommandForTest(
        process.execPath,
        ["--import", tsxImport, "--input-type=module", "--eval", script],
        process.cwd(),
      );
    } else {
      await prepareBundledAiRuntimePackage(
        sourceDir,
        outputDir,
        async () => {
          await tar.create({ cwd: archiveRoot, file: tarball, gzip: true }, ["package"]);
          return "";
        },
        {
          extractAiRuntime: async (file, destination) => {
            await tar.extract({ file, cwd: destination, strip: 1 });
          },
        },
      );
    }
    const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
    const identity = (file: string) => {
      const st = fs.lstatSync(file);
      return { dev: st.dev, ino: st.ino, mode: st.mode & 0o777 };
    };
    const installed = path.join(sourceDir, "node_modules/@openclaw/ai");
    const backup = path.join(sourceDir, "node_modules/@openclaw/.openclaw-ai-package-backup");
    const entries: InterruptedBundledAiRuntimeRecovery["expected"]["stagedRuntime"]["entries"] = [];
    const walk = (relative: string) => {
      for (const name of fs.readdirSync(path.join(installed, relative)).toSorted()) {
        const key = path.posix.join(relative, name),
          file = path.join(installed, key),
          st = fs.lstatSync(file);
        entries.push({
          ...identity(file),
          path: key,
          kind: st.isDirectory() ? "directory" : "file",
          ...(st.isFile() ? { sha256: digest(fs.readFileSync(file)) } : {}),
        });
        if (st.isDirectory()) {
          walk(key);
        }
      }
    };
    walk("");
    const input: InterruptedBundledAiRuntimeRecovery = {
      sourceDir,
      outputDir,
      expected: {
        sourceIdentity: identity(sourceDir),
        outputIdentity: identity(outputDir),
        manifestReceipt,
        selectedManifestSha256: digest(original),
        lifecycleReceiptSha256: digest(
          fs.readFileSync(path.join(sourceDir, ".artifacts/package-docs-map/receipt.json")),
        ),
        packedAiManifest: packedManifest,
        bundledManifestSha256: digest(fs.readFileSync(packagePath)),
        originalWorkspaceLink: { ...identity(backup), target: fs.readlinkSync(backup) },
        stagedRuntime: { ...identity(installed), entries },
        packedTarballs: [
          {
            ...identity(tarball),
            name: path.basename(tarball),
            sha256: digest(fs.readFileSync(tarball)),
          },
        ],
      },
    };
    return {
      input,
      original,
      packagePath,
      installed,
      backup,
      tarball,
      prepared: JSON.parse(manifestReceipt).prepared as string,
    };
  }

  it("reacquires a real interrupted AI pack and preserves ordinary postpack ownership", async () => {
    const f = await interruptedAiFixture(true);
    await expect(restorePackageManifest(f.input.sourceDir)).rejects.toThrow(
      "changed after prepack",
    );
    await expect(recoverInterruptedBundledAiRuntimePackage(f.input)).resolves.toEqual({
      state: "restored",
    });
    expect(fs.readFileSync(f.packagePath, "utf8")).toBe(f.prepared);
    expect(fs.readlinkSync(f.installed)).toBe("../../packages/ai");
    expect(fs.existsSync(f.backup)).toBe(false);
    expect(fs.existsSync(f.tarball)).toBe(false);
    await expect(recoverInterruptedBundledAiRuntimePackage(f.input)).resolves.toEqual({
      state: "already-restored",
    });
    await restorePrepackArtifacts(f.input.sourceDir);
    expect(fs.readFileSync(f.packagePath, "utf8")).toBe(f.original);
    await expect(recoverInterruptedBundledAiRuntimePackage(f.input)).resolves.toEqual({
      state: "already-restored",
    });
  });

  it.each(["manifest", "stage", "backup", "tarball"] as const)(
    "recovers after an interrupted %s settlement",
    async (step) => {
      const f = await interruptedAiFixture();
      const write = fsPromises.writeFile,
        remove = fsPromises.rm,
        rename = fsPromises.rename;
      let injected = false;
      const failure = () => Object.assign(new Error("interrupted settled step"), { code: "EIO" });
      const spies = [
        vi.spyOn(fsPromises, "writeFile").mockImplementation(async (...args) => {
          await write(...args);
          if (step === "manifest" && args[0] === f.packagePath && !injected) {
            injected = true;
            throw failure();
          }
        }),
        vi.spyOn(fsPromises, "rm").mockImplementation(async (...args) => {
          await remove(...args);
          if (
            ((step === "stage" && args[0] === f.installed) ||
              (step === "tarball" && args[0] === f.tarball)) &&
            !injected
          ) {
            injected = true;
            throw failure();
          }
        }),
        vi.spyOn(fsPromises, "rename").mockImplementation(async (...args) => {
          await rename(...args);
          if (step === "backup" && args[0] === f.backup && !injected) {
            injected = true;
            throw failure();
          }
        }),
      ];
      try {
        await expect(recoverInterruptedBundledAiRuntimePackage(f.input)).rejects.toThrow(
          "Package cleanup failed",
        );
        expect(injected).toBe(true);
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
      await recoverInterruptedBundledAiRuntimePackage(f.input);
      expect(fs.readlinkSync(f.installed)).toBe("../../packages/ai");
      expect(fs.existsSync(f.backup)).toBe(false);
      expect(fs.existsSync(f.tarball)).toBe(false);
      await restorePrepackArtifacts(f.input.sourceDir);
      expect(fs.readFileSync(f.packagePath, "utf8")).toBe(f.original);
    },
  );

  it.each([
    "manifest",
    "stage-content",
    "stage-link",
    "missing-backup",
    "wrong-backup",
    "archive",
    "outside-archive",
    "source-link",
    "receipt-link",
  ] as const)("refuses changed recovery %s before effects", async (kind) => {
    const f = await interruptedAiFixture();
    if (kind === "manifest") {
      fs.appendFileSync(f.packagePath, " ");
    }
    if (kind === "stage-content") {
      fs.appendFileSync(path.join(f.installed, "runtime.js"), "changed");
    }
    if (kind === "stage-link") {
      fs.unlinkSync(path.join(f.installed, "runtime.js"));
      fs.symlinkSync(f.packagePath, path.join(f.installed, "runtime.js"));
    }
    if (kind === "missing-backup") {
      fs.unlinkSync(f.backup);
    }
    if (kind === "wrong-backup") {
      fs.unlinkSync(f.backup);
      fs.symlinkSync("../../wrong", f.backup, "dir");
    }
    if (kind === "archive") {
      fs.appendFileSync(f.tarball, "changed");
    }
    if (kind === "outside-archive") {
      f.input.expected.packedTarballs[0]!.name = "../openclaw-ai-2026.8.1.tgz";
    }
    if (kind === "source-link") {
      f.input.sourceDir = path.join(f.input.sourceDir, "..");
    }
    if (kind === "receipt-link") {
      const q = path.join(
        f.input.sourceDir,
        ".artifacts/package-manifest/package.json.prepack-backup",
      );
      fs.renameSync(q, q + ".saved");
      fs.symlinkSync(q + ".saved", q);
    }
    const before = fs.readFileSync(f.packagePath);
    const tarBefore = fs.readFileSync(f.tarball);
    await expect(recoverInterruptedBundledAiRuntimePackage(f.input)).rejects.toThrow();
    expect(fs.readFileSync(f.packagePath)).toEqual(before);
    expect(fs.readFileSync(f.tarball)).toEqual(tarBefore);
  });

  it.each(["EACCES", "EIO"])(
    "retains all recovery obligations on %s admission failure",
    async (code) => {
      const f = await interruptedAiFixture(),
        read = fsPromises.readFile;
      const spy = vi.spyOn(fsPromises, "readFile").mockImplementation(async (...args) => {
        if (args[0] === f.packagePath) {
          throw Object.assign(new Error(code), { code });
        }
        return read(...args);
      });
      try {
        await expect(recoverInterruptedBundledAiRuntimePackage(f.input)).rejects.toThrow(code);
      } finally {
        spy.mockRestore();
      }
      expect(fs.existsSync(f.backup)).toBe(true);
      expect(fs.existsSync(f.tarball)).toBe(true);
      await recoverInterruptedBundledAiRuntimePackage(f.input);
    },
  );

  it("keeps real AI runtime pack failures visible for installer diagnostics", async () => {
    const sourceDir = tempDirs.make("openclaw-docker-ai-failure-source-");
    const outputDir = tempDirs.make("openclaw-docker-ai-failure-output-");
    const packageJsonPath = path.join(sourceDir, "package.json");
    const originalPackageJson = `${JSON.stringify({
      dependencies: { "@openclaw/ai": "workspace:*" },
      name: "openclaw",
    })}\n`;
    const aiPackageJsonPath = path.join(sourceDir, "packages", "ai", "package.json");
    const originalAiPackageJson =
      '{"name":"@openclaw/ai","devDependencies":{"@openclaw/normalization-core":"workspace:*"}}\n';
    fs.mkdirSync(path.join(sourceDir, "packages", "ai"), { recursive: true });
    fs.writeFileSync(aiPackageJsonPath, originalAiPackageJson);
    fs.writeFileSync(packageJsonPath, originalPackageJson);
    const packError = new Error("AI pack failed");

    await expect(
      prepareBundledAiRuntimePackage(
        sourceDir,
        outputDir,
        async () => {
          throw packError;
        },
        {
          prepareManifest: preparePackageManifest,
          restoreManifest: restorePackageManifest,
        },
      ),
    ).rejects.toBe(packError);
    expect(fs.readFileSync(aiPackageJsonPath, "utf8")).toBe(originalAiPackageJson);
    expect(fs.readFileSync(packageJsonPath, "utf8")).toBe(originalPackageJson);

    const restoreError = new Error("AI manifest restore failed");
    const onCleanupFailure = vi.fn();
    await expect(
      prepareBundledAiRuntimePackage(
        sourceDir,
        outputDir,
        async () => {
          throw packError;
        },
        {
          prepareManifest: preparePackageManifest,
          onCleanupFailure,
          restoreManifest: async (cwd) => {
            await restorePackageManifest(cwd);
            throw restoreError;
          },
        },
      ),
    ).rejects.toMatchObject({ cause: packError, errors: [packError, restoreError] });
    expect(onCleanupFailure).toHaveBeenCalledWith(restoreError);
  });

  it("reuses the source manifest lifecycle for ignore-scripts package artifacts", async () => {
    const sourceDir = createPackageSourceFixture("openclaw-docker-manifest-source-");
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-docker-manifest-output-"));
    const scriptsDir = path.join(sourceDir, "scripts");
    const packageJsonPath = path.join(sourceDir, "package.json");
    const originalPackageJson = `${JSON.stringify(
      {
        devDependencies: {
          "@openclaw/session-url-contract": "workspace:*",
          vitest: "4.1.10",
        },
        name: "openclaw",
        version: "2026.8.1",
      },
      null,
      2,
    )}\n`;
    const aiPackageJsonPath = path.join(sourceDir, "packages", "ai", "package.json");
    const originalAiPackageJson =
      '{"name":"@openclaw/ai","devDependencies":{"@openclaw/normalization-core":"workspace:*"}}\n';
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(path.dirname(aiPackageJsonPath), { recursive: true });
    fs.copyFileSync(
      path.join(process.cwd(), "scripts", "package-manifest.mjs"),
      path.join(scriptsDir, "package-manifest.mjs"),
    );
    fs.writeFileSync(packageJsonPath, originalPackageJson);
    fs.writeFileSync(aiPackageJsonPath, originalAiPackageJson);

    try {
      const tarball = await packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...skipDocsMapLifecycle,
        ...skipTarballModeNormalization,
        prepareBundledAiRuntime: async (_source, _output, _runCapture, options) => {
          const aiDir = path.dirname(aiPackageJsonPath);
          expect(options).toBeDefined();
          await options?.prepareManifest?.(aiDir);
          expect(
            JSON.parse(fs.readFileSync(aiPackageJsonPath, "utf8")).devDependencies,
          ).toBeUndefined();
          await options?.restoreManifest?.(aiDir);
          return async () => {};
        },
        prepareChangelog: async () => {},
        restoreChangelog: async () => {},
        runCaptureImpl: async () => {
          const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
            devDependencies?: Record<string, string>;
          };
          expect(packageJson.devDependencies).toEqual({ vitest: "4.1.10" });
          expect(fs.readFileSync(aiPackageJsonPath, "utf8")).toBe(originalAiPackageJson);
          const packedPath = path.join(outputDir, "openclaw-2026.8.1.tgz");
          fs.writeFileSync(packedPath, "package");
          return `${path.basename(packedPath)}\n`;
        },
      });

      expect(tarball).toBe(path.join(outputDir, "openclaw-2026.8.1.tgz"));
      expect(fs.readFileSync(packageJsonPath, "utf8")).toBe(originalPackageJson);
      expect(fs.readFileSync(aiPackageJsonPath, "utf8")).toBe(originalAiPackageJson);
      expect(
        fs.existsSync(
          path.join(sourceDir, ".artifacts", "package-manifest", "package.json.prepack-backup"),
        ),
      ).toBe(false);
    } finally {
      fs.rmSync(sourceDir, { recursive: true, force: true });
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it("rejects runtime-only packaging before mutating a source without that lifecycle", async () => {
    const sourceDir = createPackageSourceFixture("openclaw-runtime-unsupported-source-");
    const outputDir = tempDirs.make("openclaw-runtime-unsupported-output-");
    const packagePath = path.join(sourceDir, "package.json");
    const original = fs.readFileSync(packagePath, "utf8");
    const runCaptureImpl = vi.fn();

    await expect(
      packOpenClawPackageForDocker(sourceDir, outputDir, {
        runtimeOnly: true,
        runCaptureImpl,
      }),
    ).rejects.toThrow("Source package lifecycle does not support private runtime-only packaging.");

    expect(runCaptureImpl).not.toHaveBeenCalled();
    expect(fs.readFileSync(packagePath, "utf8")).toBe(original);
    expect(fs.existsSync(path.join(sourceDir, ".artifacts"))).toBe(false);
    expect(fs.existsSync(path.join(sourceDir, ".openclaw-lifecycle-pending"))).toBe(false);
    expect(fs.readdirSync(outputDir)).toEqual([]);
  });

  it("leaves pre-AI-workspace package sources unchanged", async () => {
    const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-docker-legacy-source-"));
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-docker-legacy-output-"));
    const packageJsonPath = path.join(sourceDir, "package.json");
    const originalPackageJson = `${JSON.stringify({
      dependencies: { "dep-a": "1.2.3" },
      name: "openclaw",
      version: "2026.7.1",
    })}\n`;
    fs.writeFileSync(packageJsonPath, originalPackageJson);
    const runCapture = vi.fn();

    try {
      const cleanup = await prepareBundledAiRuntimePackage(sourceDir, outputDir, runCapture);

      expect(runCapture).not.toHaveBeenCalled();
      expect(fs.readFileSync(packageJsonPath, "utf8")).toBe(originalPackageJson);
      await cleanup();
    } finally {
      fs.rmSync(sourceDir, { recursive: true, force: true });
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it("rejects incomplete AI workspace package sources", async () => {
    const cases = [
      {
        dependencies: { "@openclaw/ai": "workspace:*" },
        expected: "@openclaw/ai dependency requires the packages/ai workspace",
        withWorkspace: false,
      },
      {
        dependencies: {},
        expected: "root package.json must declare @openclaw/ai as a dependency",
        withWorkspace: true,
      },
    ];

    for (const testCase of cases) {
      const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-docker-invalid-source-"));
      const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-docker-invalid-output-"));
      fs.writeFileSync(
        path.join(sourceDir, "package.json"),
        `${JSON.stringify({ dependencies: testCase.dependencies, name: "openclaw" })}\n`,
      );
      if (testCase.withWorkspace) {
        fs.mkdirSync(path.join(sourceDir, "packages", "ai"), { recursive: true });
        fs.writeFileSync(path.join(sourceDir, "packages", "ai", "package.json"), "{}\n");
      }

      try {
        await expect(prepareBundledAiRuntimePackage(sourceDir, outputDir, vi.fn())).rejects.toThrow(
          testCase.expected,
        );
      } finally {
        fs.rmSync(sourceDir, { recursive: true, force: true });
        fs.rmSync(outputDir, { recursive: true, force: true });
      }
    }
  });

  it.each([
    { failures: 0, retryable: false, attempts: 1 },
    { failures: 1, retryable: true, attempts: 2 },
    { failures: 2, retryable: true, attempts: 2 },
    { failures: 1, retryable: false, attempts: 1 },
  ])(
    "restores package artifacts after $failures pack failures (retryable=$retryable)",
    async ({ failures, retryable, attempts }) => {
      const outputDir = tempDirs.make("openclaw-package-output-");
      const sourceDir = createPackageSourceFixture("openclaw-package-source-");
      const calls: string[] = [];
      const packTimeouts: unknown[] = [];
      const partialTarball = path.join(outputDir, "openclaw-incomplete.tgz");
      const failure = new Error(
        retryable ? "npm error Exit handler never called!" : "invalid package",
      );
      const packed = withEnvAsync(
        { OPENCLAW_DOCKER_PACKAGE_PACK_TIMEOUT_MS: undefined },
        async () =>
          await packOpenClawPackageForDocker(sourceDir, outputDir, {
            ...skipTarballModeNormalization,
            prepareBundledAiRuntime: skipBundledAiRuntime,
            prepareChangelog: async (cwd: string) => {
              calls.push(`prepare:${cwd}`);
            },
            restoreChangelog: async (cwd: string) => {
              calls.push(`restore-changelog:${cwd}`);
            },
            prepareDocsMap: async (cwd: string) => {
              calls.push(`prepare-docs:${cwd}`);
            },
            restoreDocsMap: async (cwd: string) => {
              calls.push(`restore-docs:${cwd}`);
            },
            runCaptureImpl: async (command: string, args: string[], cwd: string, options) => {
              calls.push(`${command}:${args.join(" ")}:${cwd}`);
              packTimeouts.push(options.timeoutMs);
              if (packTimeouts.length <= failures) {
                fs.writeFileSync(partialTarball, "incomplete");
                throw failure;
              }
              expect(fs.existsSync(partialTarball)).toBe(false);
              return "openclaw-2026.5.28.tgz\n";
            },
          }),
      );

      if (failures >= attempts) {
        await expect(packed).rejects.toBe(failure);
      } else {
        await expect(packed).resolves.toBe(path.join(outputDir, "openclaw-2026.5.28.tgz"));
      }
      expect(calls).toEqual([
        `prepare-docs:${sourceDir}`,
        `prepare:${sourceDir}`,
        ...Array(attempts).fill(
          `npm:pack --loglevel=error --ignore-scripts --pack-destination ${outputDir} --json=false:${sourceDir}`,
        ),
        `restore-changelog:${sourceDir}`,
        `restore-docs:${sourceDir}`,
      ]);
      expect(packTimeouts).toEqual(Array(attempts).fill(15 * 60 * 1000));
    },
  );

  it.each([false, true])(
    "preserves the next package's marker after a failed=%s owner releases its receipt",
    async (firstFails) => {
      const { sourceDir, outputDir, files } = createSelectedPluginPackageFixture();
      const secondOutput = tempDirs.make("openclaw-next-package-");
      const rejectedOutput = tempDirs.make("openclaw-rejected-package-");
      fs.mkdirSync(path.join(sourceDir, "docs"));
      fs.writeFileSync(path.join(sourceDir, "docs/page.md"), "# Package docs\n");
      const sourceChangelog =
        "# Changelog\n\n## 2026.8.1\n- Current package notes with enough detail.\n";
      fs.writeFileSync(path.join(sourceDir, "CHANGELOG.md"), sourceChangelog);
      await writePackageDistInventoryForPublish(sourceDir);
      const markerPath = path.join(sourceDir, ".openclaw-lifecycle-pending");
      const receiptPath = path.join(sourceDir, ".artifacts/package-docs-map/receipt.json");
      const lifecycle = {
        ...skipTarballModeNormalization,
        prepareDocsMap: preparePackageDocsMap,
        restoreDocsMap: restorePackageDocsMap,
        prepareManifest: preparePackageManifest,
        restoreManifest: restorePackageManifest,
      };
      const ready = createDeferred();
      const finishSecond = createDeferred();
      let second: Promise<string> | undefined;
      let markerAtCapture: string | undefined;
      const firstError = new Error("first pack failed");
      const first = packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...lifecycle,
        runCaptureImpl: async () => {
          const receipt = fs.readFileSync(receiptPath, "utf8");
          const marker = fs.readFileSync(markerPath, "utf8");
          await expect(
            packOpenClawPackageForDocker(sourceDir, rejectedOutput, lifecycle),
          ).rejects.toMatchObject({ code: "PACKAGE_DOCS_MAP_ACTIVE" });
          expect(fs.readFileSync(receiptPath, "utf8")).toBe(receipt);
          expect(fs.readFileSync(markerPath, "utf8")).toBe(marker);
          if (firstFails) {
            throw firstError;
          }
          fs.writeFileSync(path.join(outputDir, "openclaw-2026.8.1.tgz"), "package");
          return "openclaw-2026.8.1.tgz\n";
        },
        restoreDocsMap: async (cwd) => {
          await restorePackageDocsMap(cwd);
          second = packOpenClawPackageForDocker(sourceDir, secondOutput, {
            ...lifecycle,
            runCaptureImpl: async () => {
              markerAtCapture = fs.readFileSync(markerPath, "utf8");
              ready.resolve();
              await finishSecond.promise;
              fs.writeFileSync(path.join(secondOutput, "openclaw-2026.8.1.tgz"), "package");
              return "openclaw-2026.8.1.tgz\n";
            },
          });
          void second.catch(ready.reject);
          await ready.promise;
        },
      }).then(
        () => undefined,
        (error: unknown) => error,
      );

      let markerAfterFirst: string | undefined;
      const firstResult = await first;
      try {
        markerAfterFirst = fs.existsSync(markerPath)
          ? fs.readFileSync(markerPath, "utf8")
          : undefined;
      } finally {
        finishSecond.resolve();
        await second;
      }
      expect(firstResult).toBe(firstFails ? firstError : undefined);
      expect(second).toBeDefined();
      expect(markerAtCapture).toBe("pending\n");
      expect(markerAfterFirst).toBe("pending\n");
      expect(fs.existsSync(markerPath)).toBe(false);
      expect(fs.existsSync(receiptPath)).toBe(false);
      expect(fs.readFileSync(path.join(sourceDir, "package.json"), "utf8")).toBe(
        files["package.json"],
      );
      expect(fs.readFileSync(path.join(sourceDir, "CHANGELOG.md"), "utf8")).toBe(sourceChangelog);
    },
  );

  it("keeps the docs-map lock when changelog restoration fails", async () => {
    const sourceDir = createPackageSourceFixture("openclaw-package-source-");
    const outputDir = tempDirs.make("openclaw-package-restore-order-");
    const receiptPath = path.join(sourceDir, ".artifacts/package-docs-map/receipt.json");
    const mapPath = path.join(sourceDir, "docs/docs_map.md");
    fs.mkdirSync(path.join(sourceDir, "docs"));
    fs.writeFileSync(path.join(sourceDir, "docs/page.md"), "# Package docs\n");
    const calls: string[] = [];
    let receipt = "";
    let generatedMap = "";

    try {
      await expect(
        packOpenClawPackageForDocker(sourceDir, outputDir, {
          prepareBundledAiRuntime: skipBundledAiRuntime,
          prepareChangelog: async () => {},
          prepareDocsMap: preparePackageDocsMap,
          restoreChangelog: async () => {
            calls.push("restore-changelog");
            throw new Error("changelog restore failed");
          },
          restoreDocsMap: async (cwd) => {
            calls.push("restore-docs");
            await restorePackageDocsMap(cwd);
          },
          runCaptureImpl: async () => {
            receipt = fs.readFileSync(receiptPath, "utf8");
            generatedMap = fs.readFileSync(mapPath, "utf8");
            const packedPath = path.join(outputDir, "openclaw-2026.8.1.tgz");
            fs.writeFileSync(packedPath, "package");
            return `${path.basename(packedPath)}\n`;
          },
        }),
      ).rejects.toThrow("changelog restore failed");

      expect(calls).toEqual(["restore-changelog"]);
      expect(fs.readFileSync(receiptPath, "utf8")).toBe(receipt);
      expect(fs.readFileSync(mapPath, "utf8")).toBe(generatedMap);
      await expect(preparePackageDocsMap(sourceDir)).rejects.toMatchObject({
        code: "PACKAGE_DOCS_MAP_ACTIVE",
      });
      expect(fs.readFileSync(receiptPath, "utf8")).toBe(receipt);
    } finally {
      await restorePackageDocsMap(sourceDir);
    }
    expect(fs.existsSync(receiptPath)).toBe(false);
    expect(fs.existsSync(mapPath)).toBe(false);
  });

  it("packages Unreleased notes for explicitly non-publish stable artifacts", async () => {
    const sourceDir = createPackageSourceFixture("openclaw-unreleased-package-");
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-unreleased-output-"));
    const sourceChangelog = [
      "# Changelog",
      "",
      "## Unreleased",
      "### Fixes",
      "- Pending release notes with enough detail.",
      "",
      "## 2026.5.28",
      "- Previous release notes with enough detail.",
      "",
    ].join("\n");
    fs.writeFileSync(
      path.join(sourceDir, "package.json"),
      '{"name":"openclaw","version":"2026.5.29"}\n',
    );
    fs.writeFileSync(path.join(sourceDir, "CHANGELOG.md"), sourceChangelog);
    fs.mkdirSync(path.join(sourceDir, "docs"));
    fs.writeFileSync(path.join(sourceDir, "docs", "page.md"), "# Package page\n");
    fs.mkdirSync(path.join(sourceDir, "scripts"), { recursive: true });
    fs.copyFileSync(
      path.join(process.cwd(), "scripts", "package-docs-map.mjs"),
      path.join(sourceDir, "scripts", "package-docs-map.mjs"),
    );
    fs.copyFileSync(
      path.join(process.cwd(), "scripts", "docs-list.js"),
      path.join(sourceDir, "scripts", "docs-list.js"),
    );

    try {
      const tarball = await packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...skipTarballModeNormalization,
        allowUnreleasedChangelog: true,
        prepareBundledAiRuntime: skipBundledAiRuntime,
        runCaptureImpl: async () => {
          const packagedChangelog = fs.readFileSync(path.join(sourceDir, "CHANGELOG.md"), "utf8");
          expect(packagedChangelog).toContain("## Unreleased");
          expect(packagedChangelog).not.toContain("## 2026.5.28");
          expect(fs.readFileSync(path.join(sourceDir, "docs", "docs_map.md"), "utf8")).toContain(
            "## page.md",
          );
          const packedPath = path.join(outputDir, "openclaw-2026.5.29.tgz");
          fs.writeFileSync(packedPath, "package");
          return "openclaw-2026.5.29.tgz\n";
        },
      });

      expect(tarball).toBe(path.join(outputDir, "openclaw-2026.5.29.tgz"));
      expect(fs.readFileSync(path.join(sourceDir, "CHANGELOG.md"), "utf8")).toBe(sourceChangelog);
      expect(fs.existsSync(path.join(sourceDir, "docs", "docs_map.md"))).toBe(false);
    } finally {
      fs.rmSync(sourceDir, { recursive: true, force: true });
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it("keeps the docs surface of a pre-map source package unchanged", async () => {
    const sourceDir = createPackageSourceFixture("openclaw-frozen-package-");
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-frozen-output-"));
    const docsDir = path.join(sourceDir, "docs");
    fs.mkdirSync(docsDir);
    fs.writeFileSync(
      path.join(sourceDir, "package.json"),
      '{"name":"openclaw","version":"2026.6.33"}\n',
    );
    fs.writeFileSync(
      path.join(docsDir, "index.md"),
      '---\nsummary: "Frozen OpenClaw docs"\n---\n\n# OpenClaw\n',
    );
    expect(fs.existsSync(path.join(sourceDir, "scripts", "package-docs-map.mjs"))).toBe(false);

    try {
      const tarball = await packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...skipTarballModeNormalization,
        prepareBundledAiRuntime: skipBundledAiRuntime,
        prepareChangelog: async () => {},
        restoreChangelog: async () => {},
        runCaptureImpl: async () => {
          expect(fs.existsSync(path.join(docsDir, "docs_map.md"))).toBe(false);
          const packedPath = path.join(outputDir, "openclaw-2026.6.33.tgz");
          fs.writeFileSync(packedPath, "frozen package");
          return `${path.basename(packedPath)}\n`;
        },
      });

      expect(tarball).toBe(path.join(outputDir, "openclaw-2026.6.33.tgz"));
      expect(fs.existsSync(path.join(docsDir, "docs_map.md"))).toBe(false);
    } finally {
      fs.rmSync(sourceDir, { recursive: true, force: true });
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it.each([
    { pnpmPack: false, runtimeOnly: false },
    { pnpmPack: true, runtimeOnly: false },
    { pnpmPack: true, runtimeOnly: true },
  ])(
    "packs AI and external linked bundles with isolated workspace configuration (pnpm=$pnpmPack, runtimeOnly=$runtimeOnly)",
    async ({ pnpmPack, runtimeOnly }) => {
      const sourceDir = createPackageSourceFixture("openclaw-pnpm-bundled-source-");
      const outputDir = tempDirs.make("openclaw-pnpm-bundled-output-");
      const storeDir = tempDirs.make("openclaw-pnpm-bundled-store-");
      const cacheDir = tempDirs.make("openclaw-pnpm-bundled-cache-");
      const { packageManager, version } = JSON.parse(fs.readFileSync("package.json", "utf8")) as {
        packageManager: string;
        version: string;
      };
      const packageJson = JSON.stringify({
        name: "openclaw",
        version,
        packageManager,
        type: "module",
        types: "./dist/entry.d.ts",
        exports: { ".": { types: "./dist/entry.d.ts", default: "./dist/entry.js" } },
        files: ["dist"],
        dependencies: { "@openclaw/ai": "workspace:*", "fixture-bundle": "1.0.0" },
        bundleDependencies: ["fixture-bundle"],
        scripts: { prepack: 'node -e "process.exit(91)"' },
      });
      const workspace = "packages:\n  - packages/*\nnodeLinker: isolated\n";
      const aiDir = path.join(sourceDir, "packages/ai");
      const installedAi = path.join(sourceDir, "node_modules/@openclaw/ai");
      fs.mkdirSync(path.join(sourceDir, "dist"));
      fs.mkdirSync(path.join(aiDir, "dist"), { recursive: true });
      fs.mkdirSync(path.dirname(installedAi), { recursive: true });
      fs.writeFileSync(path.join(sourceDir, "package.json"), packageJson);
      fs.writeFileSync(path.join(sourceDir, "pnpm-workspace.yaml"), workspace);
      fs.writeFileSync(path.join(sourceDir, "dist/entry.js"), "export const worker = true;\n");
      installFixtureManifestLifecycle(sourceDir);
      const aiPackageJson = JSON.stringify({
        name: "@openclaw/ai",
        version,
        type: "module",
        types: "./dist/index.d.ts",
        exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
        files: ["dist"],
      });
      fs.writeFileSync(path.join(aiDir, "package.json"), aiPackageJson);
      fs.writeFileSync(path.join(aiDir, "dist/index.js"), "export const runtime = true;\n");
      if (!runtimeOnly) {
        fs.writeFileSync(
          path.join(sourceDir, "dist/entry.d.ts"),
          "export declare const worker: true;\n",
        );
        fs.writeFileSync(
          path.join(aiDir, "dist/index.d.ts"),
          "export declare const runtime: true;\n",
        );
      }
      fs.writeFileSync(path.join(aiDir, "source-only-marker"), "workspace source\n");
      fs.symlinkSync(aiDir, installedAi, "junction");
      const linkedBundle = path.join(sourceDir, "node_modules/fixture-bundle");
      const unrelatedLink = path.join(sourceDir, "node_modules/unbundled");
      const bundleManifest = JSON.stringify({
        name: "fixture-bundle",
        version: "1.0.0",
        type: "module",
        exports: "./index.js",
        files: ["index.js"],
        bin: { "fixture-bundle": "cli.js" },
        scripts: { prepack: 'node -e "process.exit(93)"' },
      });
      const bundleRuntime = "export const bundled = 'external payload';\n";
      const bundleCli = "#!/usr/bin/env node\nconsole.log('external payload');\n";
      const excludedBundleFiles = {
        "source-only-marker": "Synthetic excluded source\n",
        ".npmrc": "audit=false\n",
        ".env": "SYNTHETIC_FIXTURE_ONLY=not-a-secret\n",
      };
      fs.writeFileSync(path.join(storeDir, "package.json"), bundleManifest);
      fs.writeFileSync(path.join(storeDir, "index.js"), bundleRuntime);
      fs.writeFileSync(path.join(storeDir, "LICENSE"), "Synthetic test license\n");
      for (const [name, content] of Object.entries(excludedBundleFiles)) {
        fs.writeFileSync(path.join(storeDir, name), content);
      }
      // Match pnpm's installed MCP bin mode; archive normalization restores read bits.
      fs.writeFileSync(path.join(storeDir, "cli.js"), bundleCli, { mode: 0o711 });
      fs.symlinkSync(storeDir, linkedBundle, "junction");
      fs.symlinkSync(storeDir, unrelatedLink, "junction");
      const originalLink = fs.lstatSync(linkedBundle);
      const originalTarget = fs.readlinkSync(linkedBundle);
      const originalUnrelatedLink = fs.lstatSync(unrelatedLink);
      const originalCliMode = fs.statSync(path.join(storeDir, "cli.js")).mode;

      const archiveDecoyPath = path.join(
        outputDir,
        process.platform === "win32" ? "tar.exe" : "decoy-bin",
      );
      const gzipMarkerPath = path.join(outputDir, "gzip-invoked");
      // System tar and GNU tar's gzip child must resolve commands from the caller,
      // not from the directory containing the archive.
      if (process.platform === "win32") {
        fs.copyFileSync(process.execPath, archiveDecoyPath);
      } else {
        fs.mkdirSync(archiveDecoyPath);
        fs.writeFileSync(
          path.join(archiveDecoyPath, "gzip"),
          '#!/bin/sh\nprintf "invoked\\n" > "$OPENCLAW_TEST_GZIP_MARKER"\nexit 97\n',
          { mode: 0o755 },
        );
      }
      const tarball = await withEnvAsync(
        {
          NPM_CONFIG_CACHE: undefined,
          npm_config_cache: cacheDir,
          ...(process.platform === "win32"
            ? {}
            : {
                PATH: `decoy-bin${path.delimiter}${process.env.PATH ?? ""}`,
                OPENCLAW_TEST_GZIP_MARKER: gzipMarkerPath,
              }),
        },
        async () => {
          try {
            return await packOpenClawPackageForDocker(sourceDir, outputDir, {
              ...skipDocsMapLifecycle,
              ...(pnpmPack ? { pnpmPack: true } : {}),
              runtimeOnly,
              prepareChangelog: async () => {},
              restoreChangelog: async () => {},
            });
          } finally {
            expect.soft(fs.existsSync(gzipMarkerPath)).toBe(false);
            fs.rmSync(archiveDecoyPath, { recursive: true });
          }
        },
      );
      const extracted = tempDirs.make("openclaw-pnpm-bundled-extracted-");
      await tar.x({ file: tarball, cwd: extracted });
      const packedRoot = path.join(extracted, "package");
      expect(fs.readFileSync(path.join(packedRoot, "dist/entry.js"), "utf8")).toBe(
        "export const worker = true;\n",
      );
      expect(
        fs.readFileSync(path.join(packedRoot, "node_modules/@openclaw/ai/dist/index.js"), "utf8"),
      ).toBe("export const runtime = true;\n");
      expect(
        JSON.parse(fs.readFileSync(path.join(packedRoot, "package.json"), "utf8")),
      ).toMatchObject({
        dependencies: { "@openclaw/ai": version, "fixture-bundle": "1.0.0" },
        bundleDependencies: ["fixture-bundle", "@openclaw/ai"],
      });
      const packedBundle = path.join(packedRoot, "node_modules/fixture-bundle");
      expect(fs.lstatSync(packedBundle).isDirectory()).toBe(true);
      expect(fs.readFileSync(path.join(packedBundle, "package.json"), "utf8")).toBe(bundleManifest);
      expect(fs.readFileSync(path.join(packedBundle, "index.js"), "utf8")).toBe(bundleRuntime);
      expect(fs.readFileSync(path.join(packedBundle, "cli.js"), "utf8")).toBe(bundleCli);
      expect(fs.readdirSync(packedBundle).toSorted()).toEqual([
        "LICENSE",
        "cli.js",
        "index.js",
        "package.json",
      ]);
      expect(fs.readFileSync(path.join(packedBundle, "LICENSE"), "utf8")).toBe(
        "Synthetic test license\n",
      );
      if (process.platform !== "win32") {
        expect(fs.statSync(path.join(packedBundle, "cli.js")).mode & 0o777).toBe(0o755);
      }
      expect(fs.existsSync(path.join(packedRoot, "node_modules/unbundled"))).toBe(false);
      expect(
        fs.existsSync(path.join(packedRoot, "node_modules/@openclaw/ai/source-only-marker")),
      ).toBe(false);
      for (const [packageRoot, entry] of [
        [packedRoot, "entry"],
        [path.join(packedRoot, "node_modules/@openclaw/ai"), "index"],
      ] as const) {
        const manifest = JSON.parse(
          fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"),
        );
        expect(manifest.type).toBe("module");
        expect(manifest.exports["."].default).toBe(`./dist/${entry}.js`);
        expect(manifest.types).toBe(runtimeOnly ? undefined : `./dist/${entry}.d.ts`);
        expect(manifest.exports["."].types).toBe(runtimeOnly ? undefined : `./dist/${entry}.d.ts`);
        expect(manifest.private).toBe(runtimeOnly ? true : undefined);
        expect(fs.existsSync(path.join(packageRoot, `dist/${entry}.d.ts`))).toBe(!runtimeOnly);
      }
      const runtime = await runCommandForTest(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          'const worker = await import("openclaw"); const ai = await import("@openclaw/ai"); const bundle = await import("fixture-bundle"); process.stdout.write(JSON.stringify({ worker: worker.worker, runtime: ai.runtime, bundled: bundle.bundled }));',
        ],
        packedRoot,
        { captureStdout: true },
      );
      expect(JSON.parse(runtime)).toEqual({
        worker: true,
        runtime: true,
        bundled: "external payload",
      });
      const currentLink = fs.lstatSync(linkedBundle);
      expect(currentLink.isSymbolicLink()).toBe(true);
      expect([currentLink.dev, currentLink.ino]).toEqual([originalLink.dev, originalLink.ino]);
      expect(fs.readlinkSync(linkedBundle)).toBe(originalTarget);
      const currentUnrelatedLink = fs.lstatSync(unrelatedLink);
      expect(currentUnrelatedLink.isSymbolicLink()).toBe(true);
      expect([currentUnrelatedLink.dev, currentUnrelatedLink.ino]).toEqual([
        originalUnrelatedLink.dev,
        originalUnrelatedLink.ino,
      ]);
      expect(fs.readlinkSync(unrelatedLink)).toBe(originalTarget);
      expect(fs.readFileSync(path.join(storeDir, "package.json"), "utf8")).toBe(bundleManifest);
      expect(fs.readFileSync(path.join(storeDir, "index.js"), "utf8")).toBe(bundleRuntime);
      expect(fs.readFileSync(path.join(storeDir, "cli.js"), "utf8")).toBe(bundleCli);
      for (const [name, content] of Object.entries(excludedBundleFiles)) {
        expect(fs.readFileSync(path.join(storeDir, name), "utf8")).toBe(content);
      }
      expect(fs.statSync(path.join(storeDir, "cli.js")).mode).toBe(originalCliMode);
      expect(fs.readFileSync(path.join(sourceDir, "package.json"), "utf8")).toBe(packageJson);
      expect(fs.readFileSync(path.join(aiDir, "package.json"), "utf8")).toBe(aiPackageJson);
      expect(fs.readFileSync(path.join(sourceDir, "pnpm-workspace.yaml"), "utf8")).toBe(workspace);
      expect(fs.lstatSync(installedAi).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(installedAi, "source-only-marker"), "utf8")).toBe(
        "workspace source\n",
      );
      for (const packageRoot of [sourceDir, aiDir]) {
        expect(
          fs.existsSync(
            path.join(packageRoot, ".artifacts/package-manifest/package.json.prepack-backup"),
          ),
        ).toBe(false);
      }
      expect(fs.readdirSync(outputDir)).toEqual([path.basename(tarball)]);
    },
  );

  it("rejects an incomplete linked bundle during real pnpm packaging without changing source links", async () => {
    const sourceDir = createPackageSourceFixture("openclaw-pnpm-incomplete-source-");
    const outputDir = tempDirs.make("openclaw-pnpm-incomplete-output-");
    const storeDir = tempDirs.make("openclaw-pnpm-incomplete-store-");
    const cacheDir = tempDirs.make("openclaw-pnpm-incomplete-cache-");
    const { packageManager, version } = JSON.parse(fs.readFileSync("package.json", "utf8")) as {
      packageManager: string;
      version: string;
    };
    const packagePath = path.join(sourceDir, "package.json");
    const originalPackage = JSON.stringify({
      name: "openclaw",
      version,
      packageManager,
      type: "module",
      files: ["dist"],
      dependencies: { "fixture-bundle": "1.0.0" },
      bundleDependencies: ["fixture-bundle"],
      scripts: { prepack: 'node -e "process.exit(91)"' },
    });
    fs.writeFileSync(packagePath, originalPackage);
    fs.writeFileSync(path.join(sourceDir, "pnpm-workspace.yaml"), "nodeLinker: isolated\n");
    installFixtureManifestLifecycle(sourceDir);
    fs.mkdirSync(path.join(sourceDir, "dist"));
    fs.writeFileSync(path.join(sourceDir, "dist/index.js"), "export const worker = true;\n");
    fs.mkdirSync(path.join(sourceDir, "docs"));
    fs.writeFileSync(path.join(sourceDir, "docs/page.md"), "# Package docs\n");
    const originalBundleManifest = JSON.stringify({
      name: "fixture-bundle",
      version: "1.0.0",
      dependencies: { "outside-bundle": "1.0.0" },
    });
    fs.writeFileSync(path.join(storeDir, "package.json"), originalBundleManifest);
    const originalPayload = "module.exports = 'preserved payload';\n";
    fs.writeFileSync(path.join(storeDir, "index.js"), originalPayload);
    const linkedBundle = path.join(sourceDir, "node_modules/fixture-bundle");
    const unrelatedLink = path.join(sourceDir, "node_modules/unbundled");
    fs.symlinkSync(storeDir, linkedBundle, "junction");
    fs.symlinkSync(storeDir, unrelatedLink, "junction");
    const links = [linkedBundle, unrelatedLink].map((file) => ({
      file,
      stat: fs.lstatSync(file),
      target: fs.readlinkSync(file),
    }));

    await expect(
      withEnvAsync({ NPM_CONFIG_CACHE: undefined, npm_config_cache: cacheDir }, () =>
        packOpenClawPackageForDocker(sourceDir, outputDir, {
          pnpmPack: true,
          runtimeOnly: true,
          prepareDocsMap: preparePackageDocsMap,
          restoreDocsMap: restorePackageDocsMap,
          prepareChangelog: async () => {},
          restoreChangelog: async () => {},
        }),
      ),
    ).rejects.toThrow("dependency-closure staging");

    for (const { file, stat, target } of links) {
      const current = fs.lstatSync(file);
      expect(current.isSymbolicLink()).toBe(true);
      expect([current.dev, current.ino]).toEqual([stat.dev, stat.ino]);
      expect(fs.readlinkSync(file)).toBe(target);
    }
    expect(fs.readFileSync(packagePath, "utf8")).toBe(originalPackage);
    expect(fs.readFileSync(path.join(storeDir, "package.json"), "utf8")).toBe(
      originalBundleManifest,
    );
    expect(fs.readFileSync(path.join(storeDir, "index.js"), "utf8")).toBe(originalPayload);
    expect(fs.readdirSync(path.join(sourceDir, "node_modules")).toSorted()).toEqual([
      "fixture-bundle",
      "tsx",
      "unbundled",
    ]);
    for (const relativePath of [
      ".artifacts/package-docs-map/receipt.json",
      ".artifacts/package-manifest/package.json.prepack-backup",
      ".openclaw-lifecycle-pending",
      "docs/docs_map.md",
    ]) {
      expect(fs.existsSync(path.join(sourceDir, relativePath)), relativePath).toBe(false);
    }
  });

  it("normalizes npm 12 pack metadata for renamed package artifacts", async () => {
    const sourceDir = createPackageSourceFixture("openclaw-docker-pack-source-");
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-docker-pack-json-"));
    const packJsonPath = path.join(outputDir, "pack.json");
    const npmPackOutput = JSON.stringify({
      openclaw: {
        entryCount: 15_000,
        filename: "openclaw-2026.5.28.tgz",
        files: Array.from({ length: 15_000 }, (_, index) => ({
          mode: 0o644,
          path: `dist/generated/package-entry-${String(index).padStart(5, "0")}.js`,
          size: index,
        })),
        size: 7,
        unpackedSize: 7,
        version: "2026.5.28",
      },
    });
    expect(Buffer.byteLength(npmPackOutput)).toBeGreaterThan(1024 * 1024);
    const npmPackOutputPath = path.join(sourceDir, "npm-pack.json");
    fs.writeFileSync(npmPackOutputPath, npmPackOutput);

    try {
      const tarball = await packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...skipDocsMapLifecycle,
        ...skipTarballModeNormalization,
        outputName: "openclaw-current.tgz",
        packJsonPath,
        prepareBundledAiRuntime: skipBundledAiRuntime,
        prepareChangelog: async () => {},
        restoreChangelog: async () => {},
        runCaptureImpl: async (_command, _args, cwd, options) => {
          if (!options.stdoutFilePath) {
            fs.writeFileSync(path.join(outputDir, "openclaw-2026.5.28.tgz"), "package");
            return "openclaw-2026.5.28.tgz\n";
          }
          return await runCaptureForTest(
            process.execPath,
            [
              "-e",
              "process.stdout.write(require('node:fs').readFileSync(process.argv[1]))",
              npmPackOutputPath,
            ],
            cwd,
            options,
          );
        },
      });

      expect(tarball).toBe(path.join(outputDir, "openclaw-current.tgz"));
      const packJson = JSON.parse(fs.readFileSync(packJsonPath, "utf8")) as Array<{
        entryCount: number;
        filename: string;
        files: unknown[];
      }>;
      expect(packJson).toHaveLength(1);
      expect(packJson[0]).toMatchObject({
        entryCount: 15_000,
        filename: "openclaw-current.tgz",
      });
      expect(packJson[0]?.files).toHaveLength(15_000);
    } finally {
      fs.rmSync(outputDir, { force: true, recursive: true });
    }
  });

  it("cleans receipts without obscuring runner and parse failures", async () => {
    const sourceDir = createPackageSourceFixture("openclaw-package-source-");
    const originalRm = fs.promises.rm.bind(fs.promises);
    for (const failure of ["runner", "parse"] as const) {
      for (const cleanupFails of [false, true]) {
        const outputDir = tempDirs.make(`openclaw-docker-pack-${failure}-`);
        const cleanupError = new Error("receipt cleanup failed");
        let receiptPath = "";
        const rmSpy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
          if (cleanupFails && receiptPath && target === path.dirname(receiptPath)) {
            throw cleanupError;
          }
          return await originalRm(target, options);
        });
        try {
          const packPromise = packOpenClawPackageForDocker(sourceDir, outputDir, {
            ...skipDocsMapLifecycle,
            ...skipTarballModeNormalization,
            packJsonPath: path.join(outputDir, "pack.json"),
            prepareBundledAiRuntime: skipBundledAiRuntime,
            prepareChangelog: async () => {},
            restoreChangelog: async () => {},
            runCaptureImpl: async (_command, _args, _cwd, options) => {
              if (!options.stdoutFilePath) {
                fs.writeFileSync(path.join(outputDir, "openclaw-2026.5.28.tgz"), "package");
                return "openclaw-2026.5.28.tgz\n";
              }
              receiptPath = options.stdoutFilePath ?? "";
              if (failure === "runner") {
                throw new Error("npm pack failed");
              }
              fs.writeFileSync(receiptPath, "not json");
              return "";
            },
          });
          const message =
            failure === "runner" ? "npm pack failed" : "npm pack --json output was not valid JSON";
          if (cleanupFails) {
            await expect(packPromise).rejects.toMatchObject({
              cause: expect.objectContaining({ message }),
              errors: [expect.objectContaining({ message }), cleanupError],
              message: "Package operation and cleanup both failed.",
            });
          } else {
            await expect(packPromise).rejects.toThrow(message);
            expect(fs.existsSync(receiptPath)).toBe(false);
          }
          expect(receiptPath).not.toBe("");
        } finally {
          rmSpy.mockRestore();
          if (receiptPath) {
            fs.rmSync(path.dirname(receiptPath), { force: true, recursive: true });
          }
        }
      }
    }
  });

  it("rejects path-like npm pack stdout before resolving Docker package tarballs", async () => {
    const outputDir = tempDirs.make("openclaw-package-output-");
    const sourceDir = createPackageSourceFixture("openclaw-package-source-");
    for (const filename of [
      "../openclaw-2026.6.17.tgz",
      "/tmp/openclaw-2026.6.17.tgz",
      String.raw`C:\temp\openclaw-2026.6.17.tgz`,
      "openclaw-nested/evil.tgz",
      String.raw`openclaw-nested\evil.tgz`,
      "openclaw-C:evil.tgz",
    ]) {
      await expect(
        packOpenClawPackageForDocker(sourceDir, outputDir, {
          ...skipDocsMapLifecycle,
          prepareBundledAiRuntime: skipBundledAiRuntime,
          prepareChangelog: async () => {},
          restoreChangelog: async () => {},
          runCaptureImpl: async () => `${filename}\n`,
        }),
      ).rejects.toThrow("npm pack reported unsafe OpenClaw tarball filename");
    }
  });

  it("ignores unsafe and stale tarballs when scanning the package destination", async () => {
    const sourceDir = createPackageSourceFixture("openclaw-package-source-");
    const outputDir = tempDirs.make("openclaw-docker-pack-");
    const options = {
      ...skipDocsMapLifecycle,
      ...skipTarballModeNormalization,
      prepareBundledAiRuntime: skipBundledAiRuntime,
      prepareChangelog: async () => {},
      restoreChangelog: async () => {},
    };
    if (process.platform === "win32") {
      fs.mkdirSync(path.join(outputDir, "openclaw-nested"));
      fs.writeFileSync(path.join(outputDir, "openclaw-nested/evil.tgz"), "");
    } else {
      fs.writeFileSync(path.join(outputDir, "openclaw-C:evil.tgz"), "");
      fs.writeFileSync(path.join(outputDir, String.raw`openclaw-nested\evil.tgz`), "");
    }
    await expect(
      packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...options,
        runCaptureImpl: async () => "npm notice\n",
      }),
    ).rejects.toThrow("missing packed OpenClaw tarball");

    fs.writeFileSync(path.join(outputDir, "openclaw-9999.1.1.tgz"), "stale");
    const currentTarball = path.join(outputDir, "openclaw-2026.6.17.tgz");
    await expect(
      packOpenClawPackageForDocker(sourceDir, outputDir, {
        ...options,
        runCaptureImpl: async () => {
          fs.writeFileSync(currentTarball, "current");
          return "npm notice\n";
        },
      }),
    ).resolves.toBe(currentTarball);
    expect(fs.existsSync(path.join(outputDir, "openclaw-9999.1.1.tgz"))).toBe(false);
    expect(fs.readFileSync(currentTarball, "utf8")).toBe("current");
  });

  it("clamps oversized command timers before scheduling", async () => {
    await expect(
      runCommandForTest(
        process.execPath,
        ["-e", "setTimeout(() => process.exit(0), 25);"],
        process.cwd(),
        {
          killAfterMs: MAX_TIMER_TIMEOUT_MS + 1,
          timeoutMs: MAX_TIMER_TIMEOUT_MS + 1,
        },
      ),
    ).resolves.toBe("");
  });

  it.for([
    { name: "kills timed-out child process groups", survivesTerm: true },
    {
      name: "keeps fallback SIGKILL armed for descendants after the direct child exits",
      survivesTerm: false,
    },
  ])("$name", async ({ survivesTerm }, { signal }) => {
    if (process.platform === "win32") {
      return;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-package-process-tree-"));
    const childPidPath = path.join(tempDir, "child.pid");
    let childPid = 0;
    try {
      const childScript = [
        "const fs = require('node:fs');",
        "process.on('SIGTERM', () => {});",
        "fs.writeFileSync(process.env.OPENCLAW_TEST_CHILD_PID, String(process.pid));",
        "setInterval(() => {}, 1000);",
      ].join("");
      const parentScript = [
        "const { spawn } = require('node:child_process');",
        ...(survivesTerm ? ["process.on('SIGTERM', () => {});"] : []),
        `spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' });`,
        "setInterval(() => {}, 1000);",
      ].join("");

      await expectCommandTimeoutAfterReady(
        () =>
          runCommandForTest(process.execPath, ["-e", parentScript], process.cwd(), {
            env: { ...process.env, OPENCLAW_TEST_CHILD_PID: childPidPath },
            killAfterMs: 25,
            timeoutMs: 500,
          }),
        async () => {
          childPid = await readPid(childPidPath, 2000);
        },
      );
      await waitForDead(childPid, signal);
    } finally {
      if (childPid && isProcessAlive(childPid)) {
        process.kill(childPid, "SIGKILL");
        await waitForDead(childPid, AbortSignal.timeout(2_000));
      }
      fs.rmSync(tempDir, { force: true, recursive: true });
    }
  });

  it("clamps oversized kill grace before scheduling", async () => {
    if (process.platform === "win32") {
      return;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-package-grace-"));
    const donePath = path.join(tempDir, "done");
    const childPidPath = path.join(tempDir, "child.pid");
    let childPid = 0;
    try {
      const script = [
        "const fs = require('node:fs');",
        "process.on('SIGTERM', () => {",
        `  setTimeout(() => { fs.writeFileSync(${JSON.stringify(donePath)}, 'done'); process.exit(0); }, 75);`,
        "});",
        `fs.writeFileSync(${JSON.stringify(childPidPath)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n");

      await expectCommandTimeoutAfterReady(
        () =>
          runCommandForTest(process.execPath, ["-e", script], process.cwd(), {
            killAfterMs: MAX_TIMER_TIMEOUT_MS + 1,
            timeoutMs: 500,
          }),
        async () => {
          childPid = await readPid(childPidPath, 2000);
        },
      );
      expect(fs.readFileSync(donePath, "utf8")).toBe("done");
    } finally {
      if (childPid && isProcessAlive(childPid)) {
        process.kill(childPid, "SIGKILL");
        await waitForDead(childPid, AbortSignal.timeout(2_000));
      }
      fs.rmSync(tempDir, { force: true, recursive: true });
    }
  });

  it("does not fire delayed SIGKILL after a timed-out child exits during grace", async () => {
    if (process.platform === "win32") {
      return;
    }

    const tempDir = tempDirs.make("openclaw-package-grace-exit-");
    const childPidPath = path.join(tempDir, "child.pid");
    let childPid = 0;
    const killSpy = vi.spyOn(process, "kill");
    try {
      const script = [
        "const fs = require('node:fs');",
        "process.on('SIGTERM', () => process.exit(0));",
        `fs.writeFileSync(${JSON.stringify(childPidPath)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("");

      await expectCommandTimeoutAfterReady(
        () =>
          runCommandForTest(process.execPath, ["-e", script], process.cwd(), {
            killAfterMs: 100,
            timeoutMs: 25,
          }),
        async () => {
          childPid = await readPid(childPidPath, 2000);
        },
        25,
      );

      const sigkillCallsAfterExit = killSpy.mock.calls.filter(
        ([, signal]) => signal === "SIGKILL",
      ).length;
      await sleep(150);
      expect(killSpy.mock.calls.filter(([, signal]) => signal === "SIGKILL")).toHaveLength(
        sigkillCallsAfterExit,
      );
    } finally {
      killSpy.mockRestore();
      if (childPid && isProcessAlive(childPid)) {
        process.kill(childPid, "SIGKILL");
        await waitForDead(childPid, AbortSignal.timeout(2_000));
      }
    }
  });

  it("fails captured commands that exceed the stdout limit", async () => {
    const script = [
      "process.stdout.write('x'.repeat(2048));",
      "process.on('SIGTERM', () => {});",
      "setInterval(() => {}, 1000);",
    ].join("");

    await expect(
      runCommandForTest(process.execPath, ["-e", script], process.cwd(), {
        captureStdout: true,
        killAfterMs: 50,
        maxCapturedStdoutBytes: 1024,
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/exceeded captured stdout limit \(1024 bytes\)/u);
  });

  it("copies exact stdin bytes to a file and rejects capture conflicts", async () => {
    const tempDir = tempDirs.make("openclaw-package-stdout-file-");
    const stdinFilePath = path.join(tempDir, "stdin.bin");
    const stdoutFilePath = path.join(tempDir, "stdout.bin");
    const expected = Buffer.from([0, 1, 10, 13, 127, 128, 255]);
    fs.writeFileSync(stdinFilePath, expected);
    const output = await runCommandForTest(
      process.execPath,
      ["-e", "process.stdin.pipe(process.stdout)"],
      process.cwd(),
      { stdinFilePath, stdoutFilePath },
    );

    expect(output).toBe("");
    expect(fs.readFileSync(stdoutFilePath)).toEqual(expected);
    await expect(
      runCommandForTest(process.execPath, ["-e", ""], process.cwd(), {
        captureStdout: true,
        stdoutFilePath: path.join(tempDir, "conflict.bin"),
      }),
    ).rejects.toThrow("captureStdout and stdoutFilePath cannot be combined");
  });

  it("restores source artifacts before exiting after receipt-read termination", async () => {
    if (process.platform === "win32") {
      return;
    }
    const sourceDir = createPackageSourceFixture("openclaw-package-source-");
    const tempDir = tempDirs.make("openclaw-package-receipt-signal-");
    const markerPath = path.join(tempDir, "restored");
    const scriptUrl = pathToFileURL(path.resolve("scripts/package-openclaw-for-docker.mts")).href;
    const runnerScript = `
import fs from "node:fs";
const readFile = fs.promises.readFile.bind(fs.promises);
fs.promises.readFile = async (...args) => { if (String(args[0]).endsWith("/pack.json")) { process.kill(process.pid, "SIGTERM"); await new Promise((resolve) => setTimeout(resolve, 50)); } return await readFile(...args); };
const { packOpenClawPackageForDocker } = await import(${JSON.stringify(scriptUrl)});
try {
  await packOpenClawPackageForDocker(${JSON.stringify(sourceDir)}, ${JSON.stringify(tempDir)}, { packJsonPath: "result.json", normalizeTarballModes: async () => {}, prepareBundledAiRuntime: async () => async () => {}, prepareChangelog: async () => {}, prepareDocsMap: async () => {}, prepareManifest: async () => {}, restoreChangelog: async () => {}, restoreDocsMap: async () => { fs.writeFileSync(${JSON.stringify(markerPath)}, "done"); }, restoreManifest: async () => {}, runCaptureImpl: async (_command, _args, _cwd, options) => { if (options.stdoutFilePath) fs.writeFileSync(options.stdoutFilePath, '[{"filename":"openclaw-2026.5.28.tgz"}]'); fs.writeFileSync(${JSON.stringify(path.join(tempDir, "openclaw-2026.5.28.tgz"))}, "package"); return "openclaw-2026.5.28.tgz\\n"; } });
} catch (error) { process.exit(error.exitCode ?? 1); }
`;
    const runner = spawn(process.execPath, ["--input-type=module", "-e", runnerScript]);
    try {
      expect(await waitForExit(runner, 5000)).toEqual({ signal: null, status: 143 });
      expect(fs.readFileSync(markerPath, "utf8")).toBe("done");
    } finally {
      if (runner.exitCode === null && runner.signalCode === null) {
        const closed = once(runner, "close");
        runner.kill("SIGKILL");
        await closed;
      }
    }
  });

  it("forwards external termination to active child process groups", async ({ signal }) => {
    if (process.platform === "win32") {
      return;
    }

    // openclaw-temp-dir: allow retains process identities if group/runner cleanup fails.
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-package-signal-"));
    const parentPidPath = path.join(tempDir, "parent.pid");
    const childPidPath = path.join(tempDir, "child.pid");
    const scriptUrl = pathToFileURL(path.resolve("scripts/package-openclaw-for-docker.mts")).href;
    let parentPid: number | undefined;
    let runner: ReturnType<typeof spawn> | undefined;
    try {
      const childScript = "setInterval(() => {}, 1000);";
      const parentScript = [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(parentPidPath)}, String(process.pid));`,
        `const child = spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' });`,
        "fs.writeFileSync(process.env.OPENCLAW_TEST_CHILD_PID, String(child.pid));",
        "setInterval(() => {}, 1000);",
      ].join("");
      const runnerScript = [
        `import { runCommandForTest } from ${JSON.stringify(scriptUrl)};`,
        `await runCommandForTest(process.execPath, ['-e', ${JSON.stringify(parentScript)}], process.cwd(), { timeoutMs: 60000 });`,
      ].join("\n");
      runner = spawn(process.execPath, ["--input-type=module", "-e", runnerScript], {
        cwd: process.cwd(),
        env: { ...process.env, OPENCLAW_TEST_CHILD_PID: childPidPath },
        stdio: ["ignore", "ignore", "pipe"],
      });
      parentPid = await readPid(parentPidPath, 2000);
      const childPid = await readPid(childPidPath, 2000);
      runner.kill("SIGTERM");
      const result = await waitForExit(runner, 5000);

      expect(result).toEqual({ signal: null, status: 143 });
      await waitForDead(childPid, signal);
    } finally {
      try {
        // The command owns a detached group. Keep its identity before waiting for
        // descendant readiness, which can fail before childPid is assigned.
        if (!parentPid && fs.existsSync(parentPidPath)) {
          parentPid = Number(fs.readFileSync(parentPidPath, "utf8"));
        }
        if (parentPid && isProcessAlive(-parentPid)) {
          await stopProcessGroup(parentPid);
        }
      } finally {
        if (runner && runner.exitCode === null && runner.signalCode === null) {
          const closed = once(runner, "close");
          // Preserve forwarding when startup failed before the group was recorded.
          runner.kill(parentPid ? "SIGKILL" : "SIGTERM");
          await withinTest(closed, AbortSignal.timeout(2_000));
        }
      }
      fs.rmSync(tempDir, { force: true, recursive: true });
    }
  });
});
