#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { chunkFormatFilesForCommand } from "./lib/format-command-batches.mts";
import { parseStrictIntegerOption } from "./lib/strict-integer-option.ts";
import {
  type HookCache,
  configuredPreCommitHome,
  probeCachedZizmor,
  resolveCachedHook,
  runCachedHook,
  runCargoTool,
  probeVersion,
  goActionlint,
  hasPrekPackage,
  hostArgumentLimit,
  installedPrek,
  matchesVersion,
  pinnedActionlintBuild,
  PREK_VERSION,
  stageZizmor,
  prepareConfiguredHook,
  preparePrekConfig,
  ZIZMOR_VERSION,
  zizmorWheel,
} from "./lib/workflow-lint-tools.mts";
import { createPnpmRunnerSpawnSpec } from "./pnpm-runner.mts";

const ACTIONLINT_REVISION = "011a6d15e749bb3f2d771eed9c7aa0e7e3e10ee7";
const WORKFLOW_DIR = ".github/workflows";

function hasPinnedActionlint(command = "actionlint", verifiedCheckout?: string) {
  return probeVersion(command, (output) => {
    const version = output.split(/\r?\n/u, 1)[0]?.trim() ?? "";
    if (pinnedActionlintBuild(version, ACTIONLINT_REVISION, verifiedCheckout)) {
      return true;
    }
    console.warn(
      `[check-workflows] installed actionlint does not match ${ACTIONLINT_REVISION}; using pinned fallback.`,
    );
    return false;
  });
}

function run(command: string, args: readonly string[]): void {
  const failure = runChecked(command, args);
  if (failure) {
    throw new WorkflowFailure(failure);
  }
}

function runChecked(
  command: string,
  args: readonly string[],
  deferEmpty?: (stderr: Buffer) => void,
  env?: NodeJS.ProcessEnv,
) {
  const result = spawnSync(command, args, {
    env,
    stdio: deferEmpty ? ["inherit", "inherit", "pipe"] : "inherit",
    maxBuffer: Infinity,
  });
  if (result.stderr?.length) {
    if (deferEmpty && !result.error && result.status === ZIZMOR_NO_INPUTS) {
      deferEmpty(result.stderr);
    } else {
      process.stderr.write(result.stderr);
    }
  }
  if (result.error) {
    return {
      message: `[check-workflows] failed to run ${command}: ${result.error.message}`,
      status: 1,
    };
  }
  if (result.signal) {
    return { message: `[check-workflows] ${command} stopped by ${result.signal}`, status: 1 };
  }
  if (result.status !== 0) {
    return {
      message: null,
      status: result.status ?? 1,
    };
  }
  return null;
}

class WorkflowFailure extends Error {
  readonly status: number;
  constructor(failure: NonNullable<ReturnType<typeof runChecked>>) {
    super(failure.message ?? "");
    this.status = failure.status;
  }
}

const ACTIONLINT_REPO = "https://github.com/rhysd/actionlint";
const ZIZMOR_REPO = "https://github.com/zizmorcore/zizmor-pre-commit";
const ZIZMOR_REVISION = "c92afdf2c6ca336aaa8f39e2bd8d48f62dbd8e1f";
const ZIZMOR_NO_INPUTS = 3;
const configPath = ".pre-commit-config.yaml";
const skipped = new Set(
  process.env.SKIP?.split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);
const hookSettings = z.looseObject({
  id: z.string(),
  // prek accepts blank selectors as unset. Preserve null so each runner validates its own config.
  alias: z.string().nullish(),
  stages: z.array(z.string()).nullish(),
  args: z.array(z.string()).optional(),
  language: z.string().optional(),
  language_version: z.string().optional(),
  additional_dependencies: z.array(z.string()).optional(),
});

const workflowConfig = z.looseObject({
  default_stages: z.array(z.string()).nullish(),
  default_language_version: z.record(z.string(), z.string()).optional(),
  repos: z.array(
    z.looseObject({
      repo: z.string(),
      rev: z.string().optional(),
      hooks: z.array(hookSettings),
    }),
  ),
});

const stockHooks = {
  actionlint: { id: "actionlint" },
  zizmor: {
    id: "zizmor",
    args: [
      "--config",
      ".github/zizmor.yml",
      "--persona=regular",
      "--min-severity=medium",
      "--min-confidence=medium",
    ],
    exclude: "^(vendor/|apps/swabble/)",
  },
};

function workflowPlan(
  config: z.infer<typeof workflowConfig>,
  tool: HookCache["tool"],
  repo: string,
  revision: string,
) {
  const { repos, ...settings } = config;
  const matches: typeof repos = [];
  for (const entry of repos) {
    if (entry.repo !== repo) {
      continue;
    }
    const hooks = entry.hooks.filter((hook) => hook.id === tool);
    if (hooks.length) {
      matches.push({ ...entry, hooks });
    }
  }
  if (!matches.length) {
    throw new Error(`No hook with id ${tool} in ${configPath}`);
  }
  if (matches.some((entry) => entry.rev !== revision)) {
    throw new Error(`Update the pinned ${tool} runtime to match ${configPath}`);
  }
  const hooks = matches.flatMap((entry) => entry.hooks);
  const first = hooks[0]!;
  const configText = JSON.stringify({ ...settings, repos: matches });
  if (
    isDeepStrictEqual(matches, [{ repo, rev: revision, hooks: [stockHooks[tool]] }]) &&
    !Object.keys(settings).length
  ) {
    return {
      kind: "stock" as const,
      tool,
      configText,
      cache: { tool, repo, revision, args: first.args },
    };
  }
  return {
    kind: "configured" as const,
    tool,
    configText,
    caches: hooks.map((hook) => {
      const stages = hook.stages?.length ? hook.stages : settings.default_stages;
      const selected = !stages || stages.includes("pre-commit") || stages.includes("commit");
      const skip = skipped.has(tool) || skipped.has(hook.alias ?? "");
      const language = hook.language ?? (tool === "zizmor" ? "python" : "golang");
      return {
        tool,
        repo,
        revision,
        selected,
        skip,
        checkoutOnly: !selected || skip || language === "system" || language === "script",
        args: hook.args,
        dependencies: hook.additional_dependencies,
        languageVersion:
          hook.language_version && hook.language_version !== "default"
            ? hook.language_version
            : settings.default_language_version?.[language],
      };
    }),
  };
}

function workflowDigest(file: string) {
  return lstatSync(file, { throwIfNoEntry: false })?.isFile()
    ? hash("sha256", readFileSync(file))
    : null;
}

type WorkflowPlan = ReturnType<typeof workflowPlan>;

async function runPlan(plan: WorkflowPlan, files: string[], regular: string[]) {
  const { tool } = plan;
  if (plan.kind === "stock" && skipped.has(tool)) {
    return;
  }
  if (plan.kind === "configured") {
    const before = files.map(workflowDigest);
    runManagedHook(plan, files);
    if (files.some((file, i) => workflowDigest(file) !== before[i])) {
      throw new WorkflowFailure({
        message: `[check-workflows] ${tool} changed workflow files. Inspect the changes and rerun.`,
        status: 1,
      });
    }
    return;
  }
  if (!regular.length) {
    return;
  }
  if (tool === "actionlint") {
    runActionlint(plan, regular);
  } else {
    await runZizmor(plan.cache, regular);
  }
}

function zizmorGroupLimit(env = process.env) {
  if (process.platform === "win32") {
    return 30 * 1024;
  }
  const cap = 128 * 1024;
  let available = hostArgumentLimit() - 2048;
  for (const [key, value] of Object.entries(env)) {
    available -= Buffer.byteLength(key) + Buffer.byteLength(value ?? "") + 10;
  }
  return Math.max(4096, Math.min(cap, available));
}

function emitSkippedFiles(stderr: Buffer): string | undefined {
  const lines = stderr.toString("utf8").split("\n");
  const start = lines.findIndex((line) =>
    /^(?:fatal: no audit was performed|(?:error: )?no inputs collected)$/u.test(
      stripVTControlCharacters(line).trimEnd(),
    ),
  );
  if (start < 0) {
    process.stderr.write(stderr);
    return undefined;
  }
  if (start > 0) {
    process.stderr.write(lines.slice(0, start).join("\n") + "\n");
  }
  return lines.slice(start).join("\n");
}

function runHookBatches(
  tool: "actionlint" | "zizmor",
  command: string,
  args: string[],
  groups: string[][],
  env?: NodeJS.ProcessEnv,
) {
  if (!groups.length || !groups[0]?.length) {
    return runChecked(command, args, undefined, env);
  }
  const prefix = [command, ...args];
  let highestStatus = 0;
  for (const group of groups) {
    let hasInputs = false;
    const batches = chunkFormatFilesForCommand(group, prefix);
    let emptyDiagnostic: string | undefined;
    const deferEmpty =
      tool === "zizmor" && batches.length > 1
        ? (stderr: Buffer) => {
            const summary = emitSkippedFiles(stderr);
            emptyDiagnostic ??= summary;
          }
        : undefined;
    for (const batch of batches) {
      const failure = runChecked(command, [...args, ...batch], deferEmpty, env);
      const code = failure?.status ?? 0;
      if (tool === "zizmor" && code === ZIZMOR_NO_INPUTS) {
        continue;
      }
      const findings = tool === "actionlint" ? code === 1 : code >= 11 && code <= 14;
      if (failure && (!findings || failure.message)) {
        return failure;
      }
      hasInputs = true;
      highestStatus = Math.max(highestStatus, code);
    }
    if (!hasInputs) {
      if (emptyDiagnostic) {
        process.stderr.write(emptyDiagnostic);
      }
      highestStatus = Math.max(highestStatus, ZIZMOR_NO_INPUTS);
    }
  }
  return highestStatus === 0 ? null : { message: null, status: highestStatus };
}

function hookExit(failure: ReturnType<typeof runChecked>) {
  if (failure) {
    throw new WorkflowFailure({ ...failure, status: 1 });
  }
}

function runActionlint(plan: Extract<WorkflowPlan, { kind: "stock" }>, filenames: string[]) {
  const { cache } = plan;
  const lint = (command: string, env?: NodeJS.ProcessEnv) =>
    runHookBatches("actionlint", command, [], [filenames], env);
  const direct =
    hasPinnedActionlint() === true
      ? lint("actionlint")
      : goActionlint(ACTIONLINT_REVISION, hasPinnedActionlint, lint);
  if (direct !== undefined) {
    if (direct) {
      throw new WorkflowFailure(direct);
    }
    return;
  }
  const cached = resolveCachedHook(cache, hasPinnedActionlint);
  if (runCachedHook(cached, (command, env) => hookExit(lint(command, env)))) {
    return;
  }
  runManagedHook(plan, filenames);
}

function runManagedHook(plan: WorkflowPlan, files: string[]) {
  const { tool, configText } = plan;
  const customized = plan.kind === "configured";
  const { home, file } = customized
    ? prepareConfiguredHook(configText)
    : preparePrekConfig(configText, plan.cache);
  const runnerArgs = ["run", "--config", file, tool];
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (
      ["PREK_BINARY", "PREK_HOME", "PREK_SKIP"].includes(name) ||
      (!customized && name === "SKIP")
    ) {
      delete env[key];
    }
  }
  env.PREK_HOME = home;
  const warmed = customized && configuredPreCommitHome(plan.caches);
  const local = installedPrek(env);

  // Both runners validate settings before SKIP. If SKIP removes every eligible hook,
  // prek run reports no matches, so validate without installing or running the skipped hooks.
  const validateOnly =
    customized &&
    plan.caches.some((hook) => hook.selected) &&
    plan.caches.every((hook) => !hook.selected || hook.skip);
  const validation = ["validate-config", file];
  const selected = files.length ? files : [WORKFLOW_DIR + "/.no-workflows.yml"];
  if (
    customized &&
    (!local ||
      (warmed && spawnSync("pre-commit", ["--version"], { env, stdio: "ignore" }).status === 0))
  ) {
    env.PRE_COMMIT_HOME = warmed || home;
    const failure = runChecked(
      "pre-commit",
      validateOnly ? validation : [...runnerArgs, "--files", ...selected],
      undefined,
      env,
    );
    if (failure) {
      throw new WorkflowFailure({
        ...failure,
        message: failure.message
          ? `Configured ${tool} hooks need installed prek ${PREK_VERSION} or pre-commit. ${failure.message}`
          : null,
      });
    }
    return;
  }
  if (validateOnly) {
    return runPrek(local, validation, env, [], tool);
  }
  const args = [
    ...runnerArgs,
    ...(customized ? ["--stage", "pre-commit"] : []),
    "--files0-from",
    "-",
  ];
  if (!local && !hasPrekPackage()) {
    return runCargoTool("prek", PREK_VERSION, (command) =>
      runPrek({ command, args: [] }, args, env, selected, tool),
    );
  }
  runPrek(local, args, env, selected, tool);
}

function runPrek(
  local: ReturnType<typeof installedPrek>,
  args: string[],
  env: NodeJS.ProcessEnv,
  selected: string[],
  tool: HookCache["tool"],
) {
  const spec = local
    ? { command: local.command, args: [...local.args, ...args], options: { env } }
    : createPnpmRunnerSpawnSpec({
        env,
        pnpmArgs: ["dlx", `@j178/prek@${PREK_VERSION}`, ...args],
      });
  const mask = process.platform === "win32" ? undefined : process.umask(0o077);
  try {
    const result = spawnSync(spec.command, spec.args, {
      ...spec.options,
      stdio: ["pipe", "inherit", "inherit"],
      input: selected.join("\0") + "\0",
    });
    if (result.error || result.status !== 0) {
      throw new WorkflowFailure({
        status: result.status ?? 1,
        message:
          result.status === 1 && !result.error
            ? null
            : `[check-workflows] pinned prek ${tool} hook failed: ${result.error?.message ?? result.signal ?? result.status}`,
      });
    }
  } finally {
    if (mask !== undefined) {
      process.umask(mask);
    }
  }
}

function downloadTimeoutMs() {
  const timeout = parseStrictIntegerOption({
    label: "npm_config_fetch_timeout",
    raw: process.env.npm_config_fetch_timeout ?? process.env.NPM_CONFIG_FETCH_TIMEOUT,
    fallback: 120_000,
    min: 1,
  });
  if (timeout > 2_147_483_647) {
    throw new Error("npm_config_fetch_timeout must be at most 2147483647 ms");
  }
  return timeout;
}

async function runZizmor(cache: HookCache, filenames: string[]) {
  const args = stockHooks.zizmor.args;
  const version = `zizmor ${ZIZMOR_VERSION}`;
  const direct = matchesVersion("zizmor", version);
  const limit = filenames.length ? zizmorGroupLimit() : 128 * 1024;
  const cached =
    direct &&
    limit >= 30 * 1024 &&
    chunkFormatFilesForCommand(filenames, ["zizmor", ...args]).length <= 1
      ? undefined
      : resolveCachedHook(cache, direct ? undefined : probeCachedZizmor);
  const groups = chunkFormatFilesForCommand(
    filenames,
    [cached?.hookPath ?? "zizmor", ...args],
    cached?.env && filenames.length ? zizmorGroupLimit({ ...process.env, ...cached.env }) : limit,
    (arg) => (process.platform === "win32" ? arg.length : Buffer.byteLength(arg)) + 1,
  );
  const lint = (command: string, env?: NodeJS.ProcessEnv) =>
    hookExit(runHookBatches("zizmor", command, args, groups, env));
  if (direct) {
    lint("zizmor");
    return;
  }
  if (runCachedHook(cached, lint)) {
    return;
  }
  const platform = zizmorWheel();
  if (!platform) {
    return runCargoTool("zizmor", ZIZMOR_VERSION, lint);
  }
  const executable = await stageZizmor(platform, downloadTimeoutMs);
  if (typeof executable === "string") {
    lint(executable);
  } else if (!executable(lint)) {
    throw new Error(
      "Cannot stage verified zizmor. Use a private, writable, executable temporary directory.",
    );
  }
}

try {
  const config = workflowConfig.parse(parse(readFileSync(configPath, "utf8"), { merge: true }));
  const workflows = readdirSync(WORKFLOW_DIR, { withFileTypes: true })
    .filter((entry) => /\.ya?ml$/u.test(entry.name))
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const files = workflows.map((entry) => `${WORKFLOW_DIR}/${entry.name}`);
  const regular = files.filter((_, index) => workflows[index]!.isFile());
  const actionlint = workflowPlan(config, "actionlint", ACTIONLINT_REPO, ACTIONLINT_REVISION);
  const zizmor = workflowPlan(config, "zizmor", ZIZMOR_REPO, ZIZMOR_REVISION);
  await runPlan(actionlint, files, regular);
  await runPlan(zizmor, files, regular);

  run("node", ["scripts/generate-ci-git-owner.mts", "--check"]);
  run("node", ["scripts/check-composite-action-input-interpolation.mjs"]);
  run("node", ["scripts/check-no-conflict-markers.mjs"]);
} catch (error) {
  const failure =
    error instanceof WorkflowFailure
      ? error
      : new WorkflowFailure({
          message: `[check-workflows] ${error instanceof Error ? error.message : String(error)}`,
          status: 1,
        });
  if (failure.message) {
    console.error(failure.message);
  }
  console.error(`[check-workflows] FAILED (exit ${failure.status})`);
  process.exitCode = failure.status;
}
