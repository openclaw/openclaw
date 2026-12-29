#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { parse } from "yaml";
import {
  cachedHookExecutable,
  stageZizmor,
  ZIZMOR_VERSION,
  zizmorWheel,
} from "./lib/workflow-lint-tools.mts";
import { createPnpmRunnerSpawnSpec } from "./pnpm-runner.mts";

const ACTIONLINT_REVISION = "011a6d15e749bb3f2d771eed9c7aa0e7e3e10ee7";
const PRE_COMMIT_VERSION = "4.7.0";
const PRE_COMMIT_PYTHON_FLOOR = "3.10";
const WORKFLOW_DIR = ".github/workflows";

function commandExists(command: string, args: readonly string[] = ["--version"]): boolean {
  const result = spawnSync(command, args, { stdio: "ignore" });
  return !result.error && result.status === 0;
}

function hasPinnedActionlint(): boolean {
  const result = spawnSync("actionlint", ["--version"], { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    return false;
  }
  const version = result.stdout.split(/\r?\n/u, 1)[0]?.trim() ?? "";
  const revision = /^v\d+\.\d+\.\d+-(?:\d+\.)?\d{14}-([a-f0-9]{12})$/u.exec(version)?.[1];
  if (revision === ACTIONLINT_REVISION.slice(0, 12)) {
    return true;
  }
  console.warn(
    `[check-workflows] installed actionlint does not match ${ACTIONLINT_REVISION}; using pinned fallback.`,
  );
  return false;
}

function probePythonVersion(
  command: string,
): { runnable: false } | { runnable: true; version?: string } {
  const result = spawnSync(command, ["--version"], { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    return { runnable: false };
  }
  const match = /Python (\d+\.\d+(?:\.\d+)?)/u.exec(`${result.stdout ?? ""}${result.stderr ?? ""}`);
  const version = match?.[1];
  return version ? { runnable: true, version } : { runnable: true };
}

function isBelowPythonFloor(version: string, floor: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map((part) => Number(part));
  const [floorMajor = 0, floorMinor = 0] = floor.split(".").map((part) => Number(part));
  return major < floorMajor || (major === floorMajor && minor < floorMinor);
}

function run(command: string, args: readonly string[]): void {
  const failure = runChecked(command, args);
  if (failure) {
    exitWithFailure(failure);
  }
}

function runChecked(command: string, args: readonly string[]) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) {
    return {
      message: `[check-workflows] failed to run ${command}: ${result.error.message}`,
      status: 1,
    };
  }
  if (result.status !== 0) {
    return {
      message: null,
      status: result.status ?? 1,
    };
  }
  return null;
}

function exitWithFailure(failure: NonNullable<ReturnType<typeof runChecked>>): never {
  if (failure.message) {
    console.error(failure.message);
  }
  process.exit(failure.status);
}

function runGoActionlint(files: string[]): boolean {
  if (!commandExists("go", ["version"])) {
    return false;
  }
  const binDir = mkdtempSync(join(tmpdir(), "openclaw-check-workflows-actionlint-"));
  let lintFailure: ReturnType<typeof runChecked> = null;
  try {
    const installed = spawnSync(
      "go",
      ["install", `github.com/rhysd/actionlint/cmd/actionlint@${ACTIONLINT_REVISION}`],
      { stdio: "inherit", env: { ...process.env, GOBIN: binDir } },
    );
    if (installed.error || installed.status !== 0) {
      console.warn(
        `[check-workflows] Go could not acquire pinned actionlint (${installed.error?.message ?? installed.status}); trying the pinned hook.`,
      );
      return false;
    }
    lintFailure = runChecked(
      join(binDir, process.platform === "win32" ? "actionlint.exe" : "actionlint"),
      files,
    );
  } finally {
    rmSync(binDir, { force: true, recursive: true });
  }
  if (lintFailure) {
    exitWithFailure(lintFailure);
  }
  return true;
}

function runPreCommitFromTempVenv(hookArgs: string[]): boolean {
  const pythonProbe = probePythonVersion("python3");
  if (!pythonProbe.runnable) {
    return false;
  }
  if (pythonProbe.version && isBelowPythonFloor(pythonProbe.version, PRE_COMMIT_PYTHON_FLOOR)) {
    console.error(
      `[check-workflows] python3 is ${pythonProbe.version}, but pre-commit ${PRE_COMMIT_VERSION} requires Python >=${PRE_COMMIT_PYTHON_FLOOR}. Install a newer python3 or a pre-commit runtime.`,
    );
    process.exit(1);
  }
  const venvDir = mkdtempSync(join(tmpdir(), "openclaw-check-workflows-pre-commit-"));
  const python = join(venvDir, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  let postVenvFailure: ReturnType<typeof runChecked> = null;
  try {
    const venvFailure = runChecked("python3", ["-m", "venv", venvDir]);
    if (venvFailure) {
      return false;
    }
    postVenvFailure = runChecked(python, [
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      `pre-commit==${PRE_COMMIT_VERSION}`,
    ]);
    if (postVenvFailure) {
      return false;
    }
    postVenvFailure = runChecked(python, ["-m", "pre_commit", ...hookArgs]);
    return !postVenvFailure;
  } finally {
    rmSync(venvDir, { force: true, recursive: true });
    if (postVenvFailure) {
      exitWithFailure(postVenvFailure);
    }
  }
}

function runPreCommitHook(hook: string, files: string[]): void {
  const hookArgs = ["run", "--config", ".pre-commit-config.yaml", hook, "--files", ...files];
  if (commandExists("pre-commit")) {
    run("pre-commit", hookArgs);
    return;
  }
  if (commandExists("python3", ["-m", "pre_commit", "--version"])) {
    run("python3", ["-m", "pre_commit", ...hookArgs]);
    return;
  }
  if (runPreCommitFromTempVenv(hookArgs)) {
    return;
  }

  console.error(
    `[check-workflows] missing pre-commit runtime for ${hook}: install pre-commit or Python venv support for pre-commit ${PRE_COMMIT_VERSION}.`,
  );
  process.exit(1);
}

const PREK_VERSION = "0.6.2";
const ACTIONLINT_REPO = "https://github.com/rhysd/actionlint";
const ZIZMOR_REPO = "https://github.com/zizmorcore/zizmor-pre-commit";
const ZIZMOR_REVISION = "c92afdf2c6ca336aaa8f39e2bd8d48f62dbd8e1f";
const configPath = ".pre-commit-config.yaml";
type Selection = { files?: string; exclude?: string };
type Hook = Selection & { id: string; args?: string[] };
function selectPinnedHook(repo: string, revision: string, id: string, files: string[]) {
  const config = parse(readFileSync(configPath, "utf8")) as Selection & {
    repos: { repo: string; rev?: string; hooks: Hook[] }[];
  };
  const definition = config.repos.find((entry) => entry.repo === repo);
  const hook = definition?.hooks.find((entry) => entry.id === id);
  if (!hook || definition?.rev !== revision) {
    throw new Error(`Update the pinned ${id} runtime to match ${configPath}`);
  }
  return { args: hook.args, selected: hookInputs(config, hook, files) };
}

function matchesVersion(command: string, output: string): boolean {
  const probe = spawnSync(command, ["--version"], { encoding: "utf8" });
  return probe.status === 0 && probe.stdout.trim() === output;
}

function hookInputs(config: Selection, hook: Hook, files: string[]): string[] {
  if (
    process.env.SKIP?.split(",")
      .map((id) => id.trim())
      .includes(hook.id)
  ) {
    return [];
  }
  const include = [config.files, hook.files]
    .filter((pattern) => pattern !== undefined)
    .map((pattern) => new RegExp(pattern, "u"));
  const exclude = [config.exclude, hook.exclude]
    .filter((pattern) => pattern !== undefined)
    .map((pattern) => new RegExp(pattern, "u"));
  // Both pinned upstream hooks select the yaml type. identify excludes links and directories;
  // pre-commit normalizes Windows separators before applying the repository's expressions.
  return files
    .filter((file) => lstatSync(file).isFile())
    .map((file) => file.split(sep).join("/"))
    .filter(
      (name) =>
        /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(name) &&
        include.every((pattern) => pattern.test(name)) &&
        !exclude.some((pattern) => pattern.test(name)),
    );
}

function hookExit(failure: ReturnType<typeof runChecked>) {
  if (failure) {
    // Hook runners use 1 for any lint finding, including zizmor's severity-specific codes.
    exitWithFailure({ ...failure, status: 1 });
  }
}

function runActionlintHook(files: string[]) {
  const { args: hookArgs, selected } = selectPinnedHook(
    ACTIONLINT_REPO,
    ACTIONLINT_REVISION,
    "actionlint",
    files,
  );
  if (!selected.length) {
    return;
  }
  const cached = cachedHookExecutable(
    ACTIONLINT_REPO,
    ACTIONLINT_REVISION,
    "actionlint",
    commandExists,
  );
  if (cached) {
    hookExit(runChecked(cached, [...(hookArgs ?? []), ...selected]));
    return;
  }
  const args = ["run", "--config", configPath, "actionlint", "--files", ...files];
  if (matchesVersion("prek", `prek ${PREK_VERSION}`)) {
    run("prek", args);
    return;
  }
  // The pinned native runner owns the Go hook and its persistent build cache.
  // Some architectures have neither a prek npm binary nor a zizmor wheel.
  const npmPrek =
    ((process.platform === "linux" || process.platform === "darwin") &&
      ["arm64", "x64"].includes(process.arch)) ||
    (process.platform === "linux" && process.arch === "riscv64") ||
    (process.platform === "win32" && ["arm64", "x64"].includes(process.arch));
  if (!npmPrek) {
    runPreCommitHook("actionlint", files);
    return;
  }
  // The npm launcher supports a binary override. This invocation selected its pinned package.
  const env = { ...process.env };
  delete env.PREK_BINARY;
  const spec = createPnpmRunnerSpawnSpec({
    env,
    pnpmArgs: ["dlx", `@j178/prek@${PREK_VERSION}`, ...args],
  });
  const result = spawnSync(spec.command, spec.args, spec.options);
  if (result.error || result.status !== 0) {
    exitWithFailure({
      status: result.status ?? 1,
      message: `[check-workflows] pinned prek Go hook failed: ${result.error?.message ?? result.status}`,
    });
  }
}

async function runZizmor(files: string[]) {
  const { args: hookArgs, selected } = selectPinnedHook(
    ZIZMOR_REPO,
    ZIZMOR_REVISION,
    "zizmor",
    files,
  );
  if (!selected.length) {
    return;
  }
  const args = [...(hookArgs ?? ["--no-progress"]), ...selected];
  const version = `zizmor ${ZIZMOR_VERSION}`;
  if (matchesVersion("zizmor", version)) {
    hookExit(runChecked("zizmor", args));
    return;
  }
  const cached = cachedHookExecutable(ZIZMOR_REPO, ZIZMOR_REVISION, "zizmor", (file) =>
    matchesVersion(file, version),
  );
  if (cached) {
    hookExit(runChecked(cached, args));
    return;
  }
  const platform = zizmorWheel();
  if (!platform) {
    // Keep the released source-build route on targets without a published native wheel.
    runPreCommitHook("zizmor", files);
    return;
  }
  const tempDir = mkdtempSync(join(tmpdir(), "openclaw-check-workflows-zizmor-"));
  let lintFailure: ReturnType<typeof runChecked>;
  try {
    const binary = await stageZizmor(platform, tempDir);
    lintFailure = runChecked(binary, args);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  hookExit(lintFailure);
}

const workflows = readdirSync(WORKFLOW_DIR)
  .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
  .toSorted()
  .map((file) => join(WORKFLOW_DIR, file));

if (hasPinnedActionlint()) {
  run("actionlint", workflows);
} else if (!runGoActionlint(workflows)) {
  runActionlintHook(workflows);
}

await runZizmor(workflows);

run("node", ["scripts/generate-ci-git-owner.mts", "--check"]);
run("node", ["scripts/check-composite-action-input-interpolation.mjs"]);
run("node", ["scripts/check-no-conflict-markers.mjs"]);
