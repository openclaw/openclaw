#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { parse } from "yaml";
import {
  cachedHookExecutable,
  cargoLintTool,
  goActionlint,
  hasPrekPackage,
  installedPrek,
  matchesVersion,
  pinnedActionlintBuild,
  PREK_VERSION,
  stageZizmor,
  ZIZMOR_VERSION,
  zizmorWheel,
} from "./lib/workflow-lint-tools.mts";
import { createPnpmRunnerSpawnSpec } from "./pnpm-runner.mts";

const ACTIONLINT_REVISION = "011a6d15e749bb3f2d771eed9c7aa0e7e3e10ee7";
const WORKFLOW_DIR = ".github/workflows";

function hasPinnedActionlint(command = "actionlint", verifiedCheckout?: string): boolean {
  const result = spawnSync(command, ["--version"], { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    return false;
  }
  const version = result.stdout.split(/\r?\n/u, 1)[0]?.trim() ?? "";
  if (pinnedActionlintBuild(version, ACTIONLINT_REVISION, verifiedCheckout)) {
    return true;
  }
  console.warn(
    `[check-workflows] installed actionlint does not match ${ACTIONLINT_REVISION}; using pinned fallback.`,
  );
  return false;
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
  console.error(`[check-workflows] FAILED (exit ${failure.status})`);
  process.exit(failure.status);
}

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
    hasPinnedActionlint,
  );
  if (cached) {
    hookExit(runChecked(cached, [...(hookArgs ?? []), ...selected]));
    return;
  }
  const args = ["run", "--config", configPath, "actionlint", "--files0-from", "-"];
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (name === "PREK_BINARY" || name === "PREK_SKIP" || name === "SKIP") {
      delete env[key];
    }
  }
  let local = installedPrek(env);
  if (!local && !hasPrekPackage()) {
    local = { command: cargoLintTool("prek", PREK_VERSION), args: [] };
  }
  const spec = local
    ? { command: local.command, args: [...local.args, ...args], options: { env } }
    : createPnpmRunnerSpawnSpec({
        env,
        pnpmArgs: ["dlx", `@j178/prek@${PREK_VERSION}`, ...args],
      });
  const result = spawnSync(spec.command, spec.args, {
    ...spec.options,
    stdio: ["pipe", "inherit", "inherit"],
    input: selected.join("\0") + "\0",
  });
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
  const executable = platform
    ? await stageZizmor(platform)
    : cargoLintTool("zizmor", ZIZMOR_VERSION);
  hookExit(runChecked(executable, args));
}

try {
  const workflows = readdirSync(WORKFLOW_DIR)
    .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
    .toSorted()
    .map((file) => join(WORKFLOW_DIR, file));

  const actionlint = hasPinnedActionlint()
    ? "actionlint"
    : goActionlint(ACTIONLINT_REVISION, hasPinnedActionlint);
  if (actionlint) {
    run(actionlint, workflows);
  } else {
    runActionlintHook(workflows);
  }

  await runZizmor(workflows);

  run("node", ["scripts/generate-ci-git-owner.mts", "--check"]);
  run("node", ["scripts/check-composite-action-input-interpolation.mjs"]);
  run("node", ["scripts/check-no-conflict-markers.mjs"]);
} catch (error) {
  exitWithFailure({
    message: `[check-workflows] ${error instanceof Error ? error.message : String(error)}`,
    status: 1,
  });
}
