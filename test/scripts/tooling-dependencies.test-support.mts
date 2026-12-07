import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function createToolingDependencyFixture(root: string, staleAncestor = false) {
  const checkout = join(root, "checkout");
  const tooling = join(root, "tooling #root");
  const lib = join(checkout, "scripts", "lib");
  mkdirSync(lib, { recursive: true });
  for (const directory of [checkout, tooling]) {
    for (const args of [
      ["init", "--quiet", directory],
      ["-C", directory, "remote", "add", "origin", "https://github.com/openclaw/openclaw.git"],
    ]) {
      const result = spawnSync("git", args, { encoding: "utf8" });
      if (result.status !== 0) {
        throw new Error(result.stderr);
      }
    }
  }
  for (const name of [
    "tsx-cli-shim.mjs",
    "tooling-dependencies.mjs",
    "pnpm-lockfile-documents.mjs",
    "local-check-runtime.mts",
    "managed-cleanup-handoff.mts",
  ]) {
    copyFileSync(resolve("scripts/lib", name), join(lib, name));
  }
  for (const name of ["tsx.mjs", "crabbox-wrapper.mjs"]) {
    copyFileSync(resolve("scripts", name), join(checkout, "scripts", name));
  }
  const prLib = join(checkout, "scripts/pr-lib");
  mkdirSync(prLib);
  for (const name of [
    "acquire-dependencies.mjs",
    "standalone-dependencies.mjs",
    "cache-lifetime.mjs",
    "cache-lifetime-process.py",
    "dependency-lifetime-inherit.cjs",
    "git-invocation.mjs",
    "export-tree.py",
  ]) {
    copyFileSync(resolve("scripts/pr-lib", name), join(prLib, name));
  }
  copyFileSync(
    resolve("scripts/windows-cmd-helpers.mjs"),
    join(checkout, "scripts/windows-cmd-helpers.mjs"),
  );
  writeFileSync(
    join(prLib, "dependency-inputs.json"),
    JSON.stringify({ files: [], directories: [], presence: [], runtime: {} }),
  );
  writeFileSync(join(checkout, ".gitignore"), "node_modules/\n");
  writeFileSync(join(checkout, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  mkdirSync(join(root, "home"));
  writeFileSync(
    join(checkout, "package.json"),
    JSON.stringify({
      devDependencies: { tsx: "1.0.0", "fixture-pkg": "1.0.0", "private-pkg": "1.0.0" },
    }),
  );
  function writePackage(
    name: string,
    source: string,
    version = "1.0.0",
    owner = tooling,
    subpaths: Record<string, string> = {},
  ) {
    const directory = join(owner, "node_modules", name);
    mkdirSync(directory, { recursive: true });
    const exports: Record<string, string> =
      name === "tsx" ? { "./esm": "./index.mjs" } : { ".": "./index.mjs" };
    for (const [subpath, subpathSource] of Object.entries(subpaths)) {
      exports[subpath] = `${subpath}.mjs`;
      writeFileSync(join(directory, `${subpath}.mjs`), subpathSource);
    }
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({ name, version, type: "module", exports }),
    );
    writeFileSync(join(directory, "index.mjs"), source);
    return directory;
  }
  // Exercise the preload contract without installing a compiler in the fixture.
  writePackage("tsx", 'process.env.TOOLING_FIXTURE_PRELOADED = "1";');
  const packageRoot = writePackage(
    "fixture-pkg",
    'export default "qualified"; export { default as privateValue } from "private-pkg";',
  );
  writePackage("private-pkg", 'export default "root";');
  writePackage("private-pkg", 'export default "private";', "2.0.0", packageRoot);
  if (staleAncestor) {
    writePackage(
      "fixture-pkg",
      'export default "stale ancestor"; export const privateValue = "private";',
      "0.0.0-stale",
      root,
    );
  }
  writeFileSync(
    join(checkout, "scripts/crabbox-wrapper.mts"),
    `import assert from "node:assert/strict";
import value, { privateValue } from "fixture-pkg";
assert.equal(value, "qualified");
assert.equal(privateValue, "private");
assert.equal(process.env.TOOLING_FIXTURE_PRELOADED, "1");
assert.equal(process.env.TSX_DISABLE_CACHE, "1");
assert.equal(process.argv[2], "--help");
console.log("qualified bootstrap OK");
`,
  );
  writeFileSync(
    join(checkout, "scripts/ordinary.mjs"),
    'import { runTsxCliShim } from "./lib/tsx-cli-shim.mjs"; await runTsxCliShim(import.meta.url, { implementation: "./crabbox-wrapper.mts" });',
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(root, "home"),
    TMPDIR: root,
    NODE_OPTIONS: "",
    NODE_PATH: "",
    OPENCLAW_PR_TOOLING_ROOT: tooling,
  };
  for (const name of [
    "PNPM_CONFIG_MODULES_DIR",
    "pnpm_config_modules_dir",
    "npm_config_modules_dir",
    "OPENCLAW_PR_GIT",
    "TOOLING_FIXTURE_PRELOADED",
    "OPENCLAW_PR_LIFETIME_FILE",
    "OPENCLAW_PR_LIFETIME_ANCESTORS",
  ]) {
    delete env[name];
  }
  function freezeInputs() {
    const copyManifests = (relative = "") => {
      for (const entry of readdirSync(join(checkout, relative), { withFileTypes: true })) {
        if ([".git", "node_modules"].includes(entry.name)) {
          continue;
        }
        const name = join(relative, entry.name);
        if (entry.isDirectory()) {
          copyManifests(name);
        } else if (entry.name === "package.json") {
          mkdirSync(join(tooling, relative), { recursive: true });
          copyFileSync(join(checkout, name), join(tooling, name));
        }
      }
    };
    copyManifests();
    mkdirSync(join(tooling, "scripts/pr-lib"), { recursive: true });
    copyFileSync(
      join(prLib, "dependency-inputs.json"),
      join(tooling, "scripts/pr-lib/dependency-inputs.json"),
    );
    copyFileSync(join(checkout, ".gitignore"), join(tooling, ".gitignore"));
    copyFileSync(join(checkout, "pnpm-lock.yaml"), join(tooling, "pnpm-lock.yaml"));
    mkdirSync(join(tooling, "node_modules/.pnpm"), { recursive: true });
    copyFileSync(join(checkout, "pnpm-lock.yaml"), join(tooling, "node_modules/.pnpm/lock.yaml"));
    const git = (args: string[]) =>
      execFileSync("git", ["-C", checkout, ...args], { env, stdio: "pipe" });
    git(["-c", "core.sparseCheckout=false", "add", "--all"]);
    git([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "trusted fixture source",
    ]);
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  }
  freezeInputs();
  return {
    checkout,
    tooling,
    env,
    writePackage,
    freezeInputs,
    run: (entrypoint = "crabbox-wrapper.mjs", freeze = true) => {
      if (freeze) {
        freezeInputs();
      }
      return spawnSync(process.execPath, [join(checkout, "scripts", entrypoint), "--help"], {
        cwd: root,
        env,
        encoding: "utf8",
        timeout: 10_000,
      });
    },
  };
}
