import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createToolingDependencyFixture } from "./tooling-dependencies.test-support.mts";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const staleSource = 'throw new Error("STALE PACKAGE EXECUTED");';
const directoryLink = process.platform === "win32" ? "junction" : "dir";
function writeJson(file: string, value: object) {
  writeFileSync(file, JSON.stringify(value));
}
function rewrite(file: string, transform: (source: string) => string) {
  writeFileSync(file, transform(readFileSync(file, "utf8")));
}
function moveAndLink(from: string, to: string, type: "file" | "dir" | "junction" = directoryLink) {
  renameSync(from, to);
  symlinkSync(to, from, type);
}
function expectRun(
  fixture: ReturnType<typeof createToolingDependencyFixture>,
  status: number,
  stdout: string,
  entry?: string,
) {
  const result = fixture.run(entry);
  expect(result, result.stderr).toMatchObject({ status, stdout });
  expect(existsSync(join(fixture.checkout, "node_modules"))).toBe(false);
  return result;
}

it.each([
  {
    entry: "ci-refit-test-timings",
    args: JSON.parse(readFileSync("package.json", "utf8"))
      .scripts["ci:timings:refit"].split(" ")
      .slice(1),
  },
  { entry: "crabbox-setup", args: ["scripts/crabbox-setup.mjs"] },
])("bootstraps $entry without a local install", ({ entry, args }) => {
  const root = tempDirs.make("openclaw-timing-tooling-");
  const fixture = createToolingDependencyFixture(root, true);
  copyFileSync(`scripts/${entry}.mjs`, join(fixture.checkout, `scripts/${entry}.mjs`));
  copyFileSync(
    join(fixture.checkout, "scripts/crabbox-wrapper.mts"),
    join(fixture.checkout, `scripts/${entry}.mts`),
  );
  const result = spawnSync(process.execPath, [...args, "--help"], {
    cwd: fixture.checkout,
    env: fixture.env,
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(result, result.stderr).toMatchObject({ status: 0, stdout: "qualified bootstrap OK\n" });
  expect(existsSync(join(fixture.checkout, "node_modules"))).toBe(false);
});

function createWorkspaceFixture(root: string, mode: "import" | "require" = "import") {
  const fixture = createToolingDependencyFixture(root);
  const workspace = "packages/fixture-workspace";
  const source = join(fixture.checkout, workspace);
  const donor = join(fixture.tooling, workspace);
  const manifest = {
    name: "@fixture/workspace",
    type: "module",
    exports: { "./local": "./src/local.mjs" },
    dependencies: { "fixture-pkg": "2.0.0" },
    devDependencies: { tsx: "2.0.0" },
  };
  for (const directory of [source, donor]) {
    mkdirSync(join(directory, "src"), { recursive: true });
    writeJson(join(directory, "package.json"), manifest);
  }
  writeFileSync(join(source, "src/local.mjs"), 'export default "checkout";');
  writeFileSync(join(donor, "src/local.mjs"), 'throw new Error("FOREIGN SOURCE EXECUTED");');
  const entry = join(source, "src/index.mjs");
  writeFileSync(
    entry,
    `${mode === "import" ? 'import value, { privateValue } from "fixture-pkg";' : 'import { createRequire } from "node:module";\nconst { default: value, privateValue } = createRequire(import.meta.url)("fixture-pkg");'}
import local from "@fixture/workspace/local";
export { value, privateValue, local };
`,
  );
  const wrapper = join(fixture.checkout, "scripts/crabbox-wrapper.mts");
  writeFileSync(
    wrapper,
    `import { value, privateValue, local } from "../${workspace}/src/index.mjs";
console.log(value, privateValue, local, process.env.TOOLING_FIXTURE_PRELOADED);
`,
  );
  // Isolated pnpm links point out of package-local node_modules into the root store.
  const installed = fixture.writePackage(
    "fixture-pkg",
    'export default "workspace"; export { default as privateValue } from "private-pkg";',
    "2.0.0",
    join(fixture.tooling, "node_modules/.pnpm/fixture-pkg@2.0.0"),
    { "./feature": 'export { default, privateValue } from "./index.mjs";' },
  );
  fixture.writePackage("private-pkg", 'export default "workspace-private";', "3.0.0", installed);
  mkdirSync(join(donor, "node_modules"));
  const link = join(donor, "node_modules/fixture-pkg");
  symlinkSync(installed, link, directoryLink);
  return { ...fixture, source, donor, entry, wrapper, installed, link, manifest };
}

it("qualifies a donor independently of inherited hook Git context", () => {
  const root = tempDirs.make("openclaw-tooling-hook-context-");
  const fixture = createToolingDependencyFixture(root);
  execFileSync("git", ["-C", fixture.checkout, "config", "core.sparseCheckout", "true"]);
  writeFileSync(
    join(fixture.checkout, "scripts/hook-context.mjs"),
    `import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toolingDependencyOptions } from "./lib/tooling-dependencies.mjs";
const checkout = dirname(dirname(fileURLToPath(import.meta.url)));
const gitDir = join(checkout, ".git");
const index = join(checkout, "hook-index");
execFileSync("git", ["-C", checkout, "read-tree", "--empty"], {
  env: { ...process.env, GIT_INDEX_FILE: index },
});
Object.assign(process.env, {
  GIT_DIR: gitDir,
  GIT_WORK_TREE: checkout,
  GIT_COMMON_DIR: gitDir,
  GIT_INDEX_FILE: index,
  GIT_PREFIX: "scripts/",
  GIT_OBJECT_DIRECTORY: join(gitDir, "objects"),
  GIT_ALTERNATE_OBJECT_DIRECTORIES: join(gitDir, "objects"),
});
const before = { ...process.env };
const indexBefore = readFileSync(index);
try {
  toolingDependencyOptions(checkout, "hook-context");
} finally {
  assert.deepEqual({ ...process.env }, before);
  assert.deepEqual(readFileSync(index), indexBefore);
}
await import("./crabbox-wrapper.mjs");
`,
  );
  expectRun(fixture, 0, "qualified bootstrap OK\n", "hook-context.mjs");
});

it("bootstraps qualified subpaths beside a stale ancestor without linking them", () => {
  const root = tempDirs.make("openclaw-tooling-bootstrap-");
  const fixture = createToolingDependencyFixture(root, true);
  fixture.writePackage("fixture-pkg", 'export default "stale";', "0.0.0-stale", root, {
    "./advanced": 'export const legacyCopy = "stale";',
  });
  fixture.writePackage("fixture-pkg", 'export default "qualified";', "1.0.0", fixture.tooling, {
    "./advanced": 'export const copyFileDescriptorSync = "advanced";',
    "./watch": 'export const watch = "watch";',
  });
  writeFileSync(
    join(fixture.checkout, "scripts/crabbox-wrapper.mts"),
    `import { copyFileDescriptorSync } from "fixture-pkg/advanced";
import { watch } from "fixture-pkg/watch";
console.log(copyFileDescriptorSync, watch);
`,
  );
  expectRun(fixture, 0, "advanced watch\n");
  const ordinary = expectRun(fixture, 1, "", "ordinary.mjs");
  expect(ordinary.stderr).toContain("Repository dependencies are missing");
});

it.each([
  { name: "tsx", invalid: "owner" },
  { name: "fixture-pkg", invalid: "owner" },
])("rejects $name with an invalid $invalid before executing it", ({ name }) => {
  const root = tempDirs.make("openclaw-tooling-workspace-");
  const fixture = createToolingDependencyFixture(root, true);
  {
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const installed = join(fixture.tooling, "node_modules", name);
    const external = join(workspace, name);
    moveAndLink(installed, external);
  }
  const result = fixture.run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Tooling package escapes its installed dependency owner");
  expect(result.stdout).toBe("");
  expect(existsSync(join(fixture.checkout, "node_modules"))).toBe(false);
});

it.each(
  ["local only", "different root pin", "missing subpath exports"].flatMap((scenario) =>
    (["import", "require"] as const).map((mode) => ({ scenario, mode })),
  ),
)(
  "resolves workspace-owned dependencies with $scenario via $mode and preserves checkout source",
  ({ scenario, mode }) => {
    const root = tempDirs.make("openclaw-tooling-package-");
    const fixture = createWorkspaceFixture(root, mode);
    if (scenario === "local only") {
      const manifestPath = join(fixture.checkout, "package.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      delete manifest.devDependencies["fixture-pkg"];
      writeJson(manifestPath, manifest);
      rmSync(join(fixture.tooling, "node_modules/fixture-pkg"), { recursive: true });
    } else if (scenario === "different root pin") {
      rewrite(
        fixture.wrapper,
        (source) => `import assert from "node:assert/strict";
import rootValue from "fixture-pkg";
assert.equal(rootValue, "qualified");
${source}`,
      );
    } else {
      fixture.writePackage("fixture-pkg", staleSource, "0.0.0", root);
      rewrite(fixture.entry, (source) => source.replace('"fixture-pkg"', '"fixture-pkg/feature"'));
    }
    expectRun(fixture, 0, "workspace workspace-private checkout 1\n");
  },
);

it.each(
  [
    "version",
    "range pin",
    "undeclared",
    "subpath exports",
    "package escape",
    "entry escape",
    "context escape",
    "foreign workspace source",
  ].flatMap((scenario) => (["import", "require"] as const).map((mode) => ({ scenario, mode }))),
)(
  "rejects workspace dependency $scenario via $mode before package execution",
  ({ scenario, mode }) => {
    const root = tempDirs.make("openclaw-tooling-package-rejection-");
    const fixture = createWorkspaceFixture(root, mode);
    const marker = 'console.log("INVALID PACKAGE EXECUTED");';
    writeFileSync(
      join(fixture.installed, "index.mjs"),
      `${marker} export default "workspace"; export const privateValue = "private";`,
    );
    let expected = "Tooling package escapes its installed dependency owner";
    if (scenario === "version") {
      const manifestPath = join(fixture.installed, "package.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.version = "0.0.0-stale";
      writeJson(manifestPath, manifest);
      expected = "requires 2.0.0";
    } else if (scenario === "range pin" || scenario === "undeclared") {
      writeJson(join(fixture.source, "package.json"), {
        ...fixture.manifest,
        dependencies: scenario === "undeclared" ? {} : { "fixture-pkg": "^2.0.0" },
      });
      expected =
        scenario === "undeclared" && mode === "require"
          ? "MODULE_NOT_FOUND"
          : `requires ${scenario === "undeclared" ? "undeclared" : "^2.0.0"}`;
    } else if (scenario === "subpath exports") {
      rewrite(fixture.entry, (source) => source.replace('"fixture-pkg"', '"fixture-pkg/private"'));
      expected = "ERR_PACKAGE_PATH_NOT_EXPORTED";
    } else if (scenario === "entry escape") {
      const external = join(fixture.donor, "src/foreign.mjs");
      moveAndLink(join(fixture.installed, "index.mjs"), external, "file");
    } else if (scenario === "foreign workspace source") {
      const foreign = join(root, "foreign-source");
      mkdirSync(foreign);
      writeJson(join(foreign, "package.json"), { type: "module", exports: "./index.mjs" });
      writeFileSync(join(foreign, "index.mjs"), marker);
      mkdirSync(join(root, "node_modules"));
      symlinkSync(foreign, join(root, "node_modules/fixture-pkg"), directoryLink);
    } else {
      const target = scenario === "package escape" ? fixture.installed : fixture.donor;
      const external = join(root, "foreign-owner");
      moveAndLink(target, external);
    }
    const result = expectRun(fixture, 1, "");
    expect(result.stderr).toContain(expected);
  },
);

it("uses require export conditions from the qualified donor", () => {
  const root = tempDirs.make("openclaw-tooling-require-conditions-");
  const fixture = createToolingDependencyFixture(root);
  const installed = fixture.writePackage("fixture-pkg", staleSource);
  writeFileSync(join(installed, "require.cjs"), 'module.exports = "require-condition";');
  rewrite(join(installed, "package.json"), (source) =>
    JSON.stringify({
      ...JSON.parse(source),
      exports: { ".": { import: "./index.mjs", require: "./require.cjs" } },
    }),
  );
  writeFileSync(
    join(fixture.checkout, "scripts/crabbox-wrapper.mts"),
    `import { createRequire } from "node:module";
console.log(createRequire(import.meta.url)("fixture-pkg"));
`,
  );
  expectRun(fixture, 0, "require-condition\n");
});

const itPosix = process.platform === "win32" ? it.skip : it;
itPosix("borrows for edited lifecycle inputs but refreshes only trusted pnpm lock drift", () => {
  const root = tempDirs.make("openclaw-tooling-refresh-");
  const fixture = createToolingDependencyFixture(root);
  const environment = `lockfileVersion: '9.0'

importers:
  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm:
        specifier: 12.15.0
        version: 12.15.0

packages:
  pnpm@12.15.0:
    hasBin: true

snapshots:
  pnpm@12.15.0: {}
`;
  const dependencies = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:
  .:
    devDependencies:
      fixture-pkg:
        specifier: 1.0.0
        version: 1.0.0

packages:
  fixture-pkg@1.0.0: {}
  private-pkg@2.0.0: {}

snapshots:
  fixture-pkg@1.0.0:
    dependencies:
      private-pkg: 2.0.0
  private-pkg@2.0.0: {}
`;
  writeFileSync(
    join(fixture.checkout, "pnpm-lock.yaml"),
    `---\n${environment}\n---\n${dependencies}`,
  );
  fixture.freezeInputs();
  const installedLock = join(fixture.tooling, "node_modules/.pnpm/lock.yaml");
  writeFileSync(installedLock, dependencies);
  const installed = join(root, "installed");
  cpSync(join(fixture.tooling, "node_modules"), installed, { recursive: true });
  const bin = join(root, "bin");
  const calls = join(root, "install-calls");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "pnpm"),
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");
fs.cpSync(${JSON.stringify(installed)}, path.join(process.argv[3], "node_modules"), { recursive: true });
`,
    { mode: 0o755 },
  );
  fixture.env.PATH = `${bin}${delimiter}${fixture.env.PATH}`;
  const python = join(bin, "python3");
  const pythonCalled = join(root, "python-called");
  writeFileSync(
    python,
    `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(pythonCalled)}, "unexpected Python launch");
process.exit(97);
`,
    { mode: 0o755 },
  );
  const manifestPath = join(fixture.checkout, "package.json");
  const trustedManifest = readFileSync(manifestPath, "utf8");
  const lifecycleCalled = join(root, "lifecycle-called");
  const lifecycleScript = join(fixture.checkout, "candidate-prepare.cjs");
  writeFileSync(
    lifecycleScript,
    `require("node:fs").writeFileSync(${JSON.stringify(lifecycleCalled)}, "unexpected lifecycle execution");`,
  );
  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...JSON.parse(trustedManifest),
      scripts: { prepare: "node candidate-prepare.cjs" },
    }),
  );
  const warm = fixture.run(undefined, false);
  expect(warm.status, warm.stderr).toBe(0);
  expect(warm.stdout).toBe("qualified bootstrap OK\n");
  expect(existsSync(calls)).toBe(false);
  expect(existsSync(pythonCalled)).toBe(false);
  expect(existsSync(lifecycleCalled)).toBe(false);
  expect(existsSync(join(fixture.checkout, "node_modules"))).toBe(false);
  writeFileSync(installedLock, dependencies.replace("private-pkg: 2.0.0", "private-pkg: 0.9.0"));
  const refused = fixture.run(undefined, false);
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("Dependency install inputs differ from trusted main");
  expect(refused.stdout).toBe("");
  expect(existsSync(calls)).toBe(false);
  expect(existsSync(pythonCalled)).toBe(false);
  expect(existsSync(lifecycleCalled)).toBe(false);
  writeFileSync(manifestPath, trustedManifest);
  rmSync(lifecycleScript);
  rmSync(python);
  const donorBefore = readFileSync(
    join(fixture.tooling, "node_modules/fixture-pkg/package.json"),
    "utf8",
  );
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = fixture.run(undefined, false);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("qualified bootstrap OK\n");
    expect(result.stderr).toContain("Using frozen scripts/pr dependency installation:");
    expect(existsSync(join(fixture.checkout, "node_modules"))).toBe(false);
  }
  const installs = readFileSync(calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(installs).toHaveLength(1);
  expect(installs[0].slice(2)).toEqual(["install", "--frozen-lockfile", "--prefer-offline"]);
  expect(readFileSync(join(fixture.tooling, "node_modules/fixture-pkg/package.json"), "utf8")).toBe(
    donorBefore,
  );
});
