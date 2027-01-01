import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectNpmPackInventory } from "../../scripts/lib/npm-pack-inventory.mts";
import { resolveNpmRunner } from "../../scripts/npm-runner.mts";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const node = resolveTestNodeExecPath();
const bundledNpm = createRequire(import.meta.url).resolve("npm/package.json");

describe.skipIf(process.platform === "win32")("npm inventory with installed npm", () => {
  for (const layout of ["bundled", "PATH-only"] as const) {
    it(`matches ${layout} npm with its inventory strategy`, () => {
      const root = tempDirs.make("npm-pack-inventory-real-");
      const packageRoot = path.join(root, "package");
      const bin = path.join(root, "bin");
      fs.mkdirSync(path.join(bin, "node_modules"), { recursive: true });
      fs.symlinkSync(node, path.join(bin, "node"));
      if (layout === "bundled") {
        fs.symlinkSync(path.dirname(bundledNpm), path.join(bin, "node_modules/npm"));
      } else {
        const wrapper = path.join(bin, "npm");
        const cli = path.join(path.dirname(bundledNpm), "bin/npm-cli.js");
        fs.writeFileSync(wrapper, `#!/usr/bin/env node\nrequire(${JSON.stringify(cli)});\n`);
        fs.chmodSync(wrapper, 0o755);
      }
      const isolatedEnv = {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_/iu.test(key))),
        HOME: root,
        USERPROFILE: root,
        XDG_CACHE_HOME: root,
        XDG_CONFIG_HOME: root,
        NPM_CONFIG_CACHE: path.join(root, "cache"),
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      };
      const files = {
        "package.json": JSON.stringify({
          name: "inventory-fixture",
          version: "1.0.0",
          files: ["lib"],
          main: "main.js",
          bin: { fixture: "bin/cli.js" },
          dependencies: { dep: "1.0.0" },
          bundleDependencies: ["dep"],
          scripts: { prepack: "exit 99", prepare: "exit 99" },
        }),
        "README.md": "fixture",
        LICENSE: "fixture",
        "main.js": "export {};",
        "bin/cli.js": "#!/usr/bin/env node\n",
        "lib/keep.js": "export {};",
        "lib/omit.js": "export {};",
        "lib/.npmignore": "omit.js\n",
        "excluded.txt": "excluded",
        "node_modules/dep/package.json": JSON.stringify({ name: "dep", version: "1.0.0" }),
        "node_modules/dep/index.js": "export {};",
      };
      for (const [file, content] of Object.entries(files)) {
        const destination = path.join(packageRoot, file);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, content);
      }
      fs.symlinkSync("keep.js", path.join(packageRoot, "lib/link.js"));
      const runnerParams = { execPath: path.join(bin, "node"), platform: process.platform };
      const runner = resolveNpmRunner({
        ...runnerParams,
        env: isolatedEnv,
        npmArgs: [
          `--prefix=${root}`,
          "pack",
          packageRoot,
          "--dry-run",
          "--json",
          "--ignore-scripts",
          "--offline",
          "--workspaces=false",
        ],
      });
      const cli = spawnSync(runner.command, runner.args, {
        cwd: root,
        env: isolatedEnv,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(cli.status, cli.stderr).toBe(0);
      const parsed = JSON.parse(cli.stdout);
      const cliFiles = (Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]).files
        .map((file: { path: string }) => file.path)
        .toSorted();
      expect(cliFiles).toEqual([
        "LICENSE",
        "README.md",
        "bin/cli.js",
        "lib/keep.js",
        "main.js",
        "node_modules/dep/index.js",
        "node_modules/dep/package.json",
        "package.json",
      ]);

      const preload = path.join(root, "reject-payload-read.cjs");
      fs.writeFileSync(
        preload,
        `const fs = require('node:fs');
const target = ${JSON.stringify(path.join(packageRoot, "lib/keep.js"))};
for (const name of ['open', 'openSync']) {
  const original = fs[name];
  fs[name] = function(file, ...args) {
    if (String(file) === target) throw new Error('package payload read');
    return original.call(this, file, ...args);
  };
}`,
      );
      const packageJson = path.join(packageRoot, "package.json");
      const original = fs.readFileSync(packageJson);
      fs.chmodSync(packageJson, 0o444);
      const originalMode = fs.statSync(packageJson).mode;
      const sourceEnv = { ...isolatedEnv, NODE_OPTIONS: `--require=${JSON.stringify(preload)}` };
      if (layout === "bundled") {
        expect(
          collectNpmPackInventory(packageRoot, { runnerParams, sourceEnv, timeoutMs: 30_000 })
            .files,
        ).toEqual(cliFiles);
      } else {
        expect(
          collectNpmPackInventory(packageRoot, {
            runnerParams,
            sourceEnv: isolatedEnv,
            timeoutMs: 30_000,
          }).files,
        ).toEqual(cliFiles);
        expect(() =>
          collectNpmPackInventory(packageRoot, { runnerParams, sourceEnv, timeoutMs: 30_000 }),
        ).toThrow("package payload read");
      }
      expect(fs.readFileSync(packageJson)).toEqual(original);
      expect(fs.statSync(packageJson).mode).toBe(originalMode);

      fs.chmodSync(packageJson, 0o644);
      const invalidManifest = JSON.stringify({ name: "inventory-fixture" });
      fs.writeFileSync(packageJson, invalidManifest);
      expect(() =>
        collectNpmPackInventory(packageRoot, { runnerParams, sourceEnv, timeoutMs: 30_000 }),
      ).toThrow("Invalid package");
      expect(fs.readFileSync(packageJson, "utf8")).toBe(invalidManifest);
      fs.writeFileSync(
        packageJson,
        JSON.stringify({ ...JSON.parse(original.toString()), overrides: {} }),
      );
      expect(() =>
        collectNpmPackInventory(packageRoot, { runnerParams, sourceEnv, timeoutMs: 30_000 }),
      ).toThrow("package payload read");
    });
  }
});
