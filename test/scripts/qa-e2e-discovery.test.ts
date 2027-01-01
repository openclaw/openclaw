import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { readQaBootstrapScenarioCatalog } from "../../extensions/qa-lab/test-api.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const repoRoot = path.resolve(import.meta.dirname, "../..");

function add(root: string, file: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), "");
}

it("discovers renamed native files directly from a source checkout", () => {
  const root = tempDirs.make("qa-native-inventory-");
  const env = createNestedGitEnv();
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, env, stdio: "ignore" });
  git(["init"]);
  const old = "test/old-gateway-path.e2e.test.ts";
  const moved = "ui/src/e2e/new-browser-path.e2e.test.ts";
  const pty = "src/tui/tui-console-pty.e2e.test.ts";
  const browser = "extensions/qa-lab/src/control-ui-media-transcript.real-gateway.e2e.test.ts";
  const sparse = "test/not-checked-out.e2e.test.ts";
  const journey = "test/e2e/qa-lab/agents/sample.journey.e2e.test.ts";
  const sdk = "packages/sdk/src/app-sdk-external-boundary.e2e.test.ts";
  const docker = "test/e2e/qa-lab/runtime/package-openclaw-for-docker.e2e.test.ts";
  for (const file of [
    old,
    moved,
    pty,
    browser,
    journey,
    sdk,
    docker,
    sparse,
    "test/helper.test.ts",
  ]) {
    add(root, file);
  }
  add(root, "test/fixtures/example.e2e.test.ts");
  git(["add", "."]);
  git(["update-index", "--skip-worktree", sparse]);
  fs.unlinkSync(path.join(root, sparse));
  fs.unlinkSync(path.join(root, old));
  const rows = JSON.parse(
    execFileSync(
      process.execPath,
      [path.join(repoRoot, "scripts/qa/discover-native-e2e.mjs"), "--e2e", "--json"],
      { cwd: path.join(root, "test"), env, encoding: "utf8" },
    ),
  );
  expect(rows).toEqual([
    { file: browser, runner: "browser" },
    { file: sdk, runner: "package-contract" },
    { file: pty, runner: "pty" },
    { file: journey, runner: "gateway" },
    { file: docker, runner: "package-contract" },
    { file: moved, runner: "browser" },
  ]);
});

it("honors --repo-root over Git settings inherited from another checkout", () => {
  const env = createNestedGitEnv();
  const parent = tempDirs.make("qa-git-siblings-");
  const outer = path.join(parent, "checkout");
  const selected = path.join(parent, process.platform === "win32" ? "selected" : "checkout ");
  for (const cwd of [outer, selected]) {
    fs.mkdirSync(cwd);
    execFileSync("git", ["init"], { cwd, env, stdio: "ignore" });
  }
  add(outer, "test/wrong.e2e.test.ts");
  add(selected, "test/selected.e2e.test.ts");
  const output = execFileSync(
    process.execPath,
    [
      path.join(repoRoot, "scripts/qa/discover-native-e2e.mjs"),
      "--e2e",
      "--repo-root",
      selected,
      "--json",
    ],
    {
      cwd: outer,
      env: {
        ...env,
        GIT_DIR: path.join(outer, ".git"),
        GIT_WORK_TREE: outer,
        GIT_INDEX_FILE: path.join(outer, ".git/index"),
      },
      encoding: "utf8",
    },
  );
  expect(JSON.parse(output)).toEqual([{ file: "test/selected.e2e.test.ts", runner: "gateway" }]);
});

it("requires exactly one curated owner for each convention-paired QA journey", () => {
  const discovered = fs
    .globSync("test/e2e/qa-lab/**/*.journey.e2e.test.ts", { cwd: repoRoot })
    .map((file) => file.split(path.sep).join("/"))
    .toSorted();
  expect(discovered.length).toBeGreaterThan(0);
  const catalog = readQaBootstrapScenarioCatalog().scenarios;
  const pairedPaths = catalog.flatMap(({ execution }) =>
    execution.kind === "vitest" && execution.path.endsWith(".journey.e2e.test.ts")
      ? [execution.path]
      : [],
  );
  expect(pairedPaths.toSorted()).toEqual(discovered);
  for (const file of discovered) {
    const owners = catalog.filter(
      ({ execution }) => execution.kind !== "flow" && execution.path === file,
    );
    const expectedYaml = file
      .replace("test/e2e/qa-lab/", "qa/scenarios/")
      .replace(/\.journey\.e2e\.test\.ts$/u, ".yaml");
    expect(
      owners.map(({ sourcePath }) => sourcePath),
      file,
    ).toEqual([expectedYaml]);
  }
});
