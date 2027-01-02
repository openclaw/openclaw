#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { isAlias, isScalar, parseDocument, Scalar, Schema, type SchemaOptions, visit } from "yaml";
import { z } from "zod";
import {
  chunkFormatFilesForCommand,
  chunkWindowsFileArguments,
} from "./lib/format-command-batches.mts";
import { parseStrictIntegerOption } from "./lib/strict-integer-option.ts";
import {
  cachedPreCommitHome,
  canInheritPreCommitHome,
  type HookCache,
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
  acquireNpmPrek,
  prekSpawnSpec,
  PREK_VERSION,
  stageZizmor,
  withStockHook,
  withPreCommitStage,
  withPrivateHookUmask,
  workflowHookEnv,
  cachedPrekConfig,
  preparePrekConfig,
  ZIZMOR_VERSION,
  zizmorWheel,
} from "./lib/workflow-lint-tools.mts";

const ACTIONLINT_REVISION = "011a6d15e749bb3f2d771eed9c7aa0e7e3e10ee7";
const ACTIONLINT_MIN_PRE_COMMIT_MAJOR = 3;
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

function run(command: string, args: readonly string[], env?: NodeJS.ProcessEnv): void {
  const failure = runChecked(command, args, undefined, env);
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
const manifestsWithoutAliases = new Map([
  [ACTIONLINT_REPO, ACTIONLINT_REVISION],
  [ZIZMOR_REPO, ZIZMOR_REVISION],
  ["https://github.com/pre-commit/pre-commit-hooks", "v6.0.0"],
  ["https://github.com/koalaman/shellcheck-precommit", "v0.11.0"],
  ["https://github.com/astral-sh/ruff-pre-commit", "580f4ecf88124e8226fb96231fe92f115d14b339"],
]);

const ZIZMOR_NO_INPUTS = 3;
const configPath = ".pre-commit-config.yaml";
function skippedHooks(runner: "pre-commit" | "prek") {
  const isSpace = (character: string) =>
    /\p{White_Space}/u.test(character) ||
    (runner === "pre-commit" && character >= "\x1c" && character <= "\x1f");
  const skips = new Set<string>();
  for (const token of process.env.SKIP?.split(",") ?? []) {
    let start = 0;
    let end = token.length;
    while (start < end && isSpace(token.charAt(start))) {
      start++;
    }
    while (start < end && isSpace(token.charAt(end - 1))) {
      end--;
    }
    if (start < end) {
      skips.add(token.slice(start, end));
    }
  }
  return skips;
}

const preCommitSkips = skippedHooks("pre-commit");
const prekSkips = skippedHooks("prek");
const languageVersion = z.union([z.string(), z.looseObject({})]);
const hookSettings = z.looseObject({
  id: z.string(),
  alias: z.string().nullish(),
  stages: z.array(z.string()).nullish(),
  args: z.array(z.string()).nullish(),
  language: z.string().nullish(),
  language_version: languageVersion.nullish(),
  additional_dependencies: z.array(z.string()).nullish(),
});

const workflowConfig = z.looseObject({
  default_stages: z.array(z.string()).nullish(),
  default_language_version: z.record(z.string(), languageVersion).nullish(),
  repos: z.array(
    z.looseObject({
      repo: z.string(),
      rev: z.string().optional(),
      hooks: z.array(hookSettings),
    }),
  ),
});

const hookSchema: SchemaOptions = { schema: "failsafe", customTags: ["bool", "null"] };

const runnerTags = new Schema({ schema: "yaml-1.1" }).tags;
const stringTag = "tag:yaml.org,2002:str";

function scalarTag(node: Scalar) {
  if (node.tag && node.tag !== "!") {
    return node.tag;
  }
  if (node.type === Scalar.PLAIN || node.tag === "!") {
    const text = node.source ?? String(node.value);
    return runnerTags.find((tag) => tag.test?.test(text))?.tag ?? stringTag;
  }
  return stringTag;
}

function readWorkflowConfig() {
  const bytes = readFileSync(configPath);
  const document = parseDocument(bytes.toString("utf8"), {
    ...hookSchema,
    merge: true,
    uniqueKeys(left, right) {
      if (!isScalar(left) || !isScalar(right)) {
        return left === right;
      }
      return left.value === right.value && scalarTag(left) === scalarTag(right);
    },
  });
  const [error] = document.errors;
  if (error) {
    throw error;
  }
  visit(document, {
    Pair(_key, pair) {
      if (isScalar(pair.key) && pair.key.tag === stringTag && pair.key.value === "<<") {
        pair.key.type = Scalar.QUOTE_DOUBLE;
      }
      if (isAlias(pair.key)) {
        const target = pair.key.resolve(document);
        if (isScalar(target) && typeof target.value === "symbol") {
          pair.key = target;
        }
      }
    },
  });
  return { bytes, config: workflowConfig.parse(document.toJS()) };
}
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
  { config, bytes }: ReturnType<typeof readWorkflowConfig>,
  tool: HookCache["tool"],
  pinnedRepo: string,
  revision: string,
) {
  const { repos, ...settings } = config;
  const matches: typeof repos = [];
  let repo: string | undefined;
  for (const entry of repos) {
    const upstream = entry.repo
      .toLowerCase()
      .replace(
        /^(?:git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/|https:\/\/github\.com:443\/)/u,
        "https://github.com/",
      )
      .replace(/(?:\.git)?\/?$/u, "");
    const mayInheritAlias =
      entry.repo !== "local" &&
      entry.repo !== "meta" &&
      (!entry.rev || manifestsWithoutAliases.get(upstream) !== entry.rev);
    if (upstream === pinnedRepo && entry.hooks.some((hook) => hook.id === tool)) {
      if (entry.rev !== revision) {
        throw new Error(`Update the pinned ${tool} runtime to match ${configPath}`);
      }
      repo = entry.repo;
    }
    const hooks = entry.hooks.filter(
      (hook) =>
        hook.id === tool ||
        hook.alias === tool ||
        (mayInheritAlias && (hook.alias === undefined || hook.alias === null)),
    );
    if (hooks.length) {
      matches.push({ ...entry, hooks });
    }
  }
  if (!repo) {
    throw new Error(`No hook with id ${tool} in ${configPath}`);
  }
  if (
    Object.keys(settings).length ||
    !isDeepStrictEqual(matches, [{ repo, rev: revision, hooks: [stockHooks[tool]] }])
  ) {
    return { kind: "configured" as const, tool, bytes, matches };
  }
  return {
    kind: "stock" as const,
    tool,
    configText: JSON.stringify({ repos: matches }),
    cache: { tool, repo, revision },
  };
}

function workflowFingerprint(file: string) {
  let info;
  try {
    info = statSync(file, { bigint: true, throwIfNoEntry: false });
    return info?.isFile() ? hash("sha256", readFileSync(file)) : null;
  } catch (error) {
    const code = error instanceof Error && "code" in error && error.code;
    if (code !== "EACCES" && code !== "EPERM") {
      throw error;
    }
    const { dev, ino, size, mtimeNs, ctimeNs } = info ?? lstatSync(file, { bigint: true });
    return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
  }
}

type WorkflowPlan = ReturnType<typeof workflowPlan>;

async function runPlan(plan: WorkflowPlan, inputs: ReturnType<typeof workflowInputs>) {
  const { files, regular } = inputs;
  const { tool } = plan;
  if (plan.kind === "stock" && preCommitSkips.has(tool)) {
    return;
  }
  if (plan.kind === "configured") {
    const before = files.map(workflowFingerprint);
    runConfiguredHook(plan, files);
    if (
      !isDeepStrictEqual(workflowInputs(), inputs) ||
      files.some((file, i) => workflowFingerprint(file) !== before[i])
    ) {
      throw new WorkflowFailure({
        message: `[check-workflows] ${tool} changed workflow files. Inspect the changes and rerun.`,
        status: 1,
      });
    }
    return;
  }
  if (tool === "actionlint") {
    if (files.length) {
      runActionlint(plan, inputs);
    }
  } else if (regular.length) {
    await runZizmor(plan, regular);
  }
}

function zizmorGroupLimit(env = process.env, cap = 128 * 1024) {
  if (process.platform === "win32") {
    return 30 * 1024;
  }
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
  tool: "actionlint" | "zizmor" | "pre-commit",
  command: string,
  args: string[],
  groups: string[][],
  env?: NodeJS.ProcessEnv,
  serialPreCommit = false,
) {
  if (!groups.length || !groups[0]?.length) {
    return runChecked(command, args, undefined, env);
  }
  const prefix = [command, ...args];
  let highestStatus = 0;
  for (const group of groups) {
    let hasInputs = false;
    const batches = !serialPreCommit
      ? chunkFormatFilesForCommand(group, prefix)
      : process.platform === "win32"
        ? chunkWindowsFileArguments(group, prefix)
        : chunkFormatFilesForCommand(
            group,
            prefix,
            zizmorGroupLimit(env, Infinity),
            (arg) => Buffer.byteLength(arg) + 9,
          );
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
      const findings = tool === "zizmor" ? code >= 11 && code <= 14 : code === 1;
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

function runActionlint(
  plan: StockPlan,
  { files, regular, nonFiles }: ReturnType<typeof workflowInputs>,
) {
  const { cache } = plan;
  const lint = (command: string, env?: NodeJS.ProcessEnv) => {
    for (const file of nonFiles) {
      if (!statSync(file).isFile()) {
        throw new Error(`Expected a regular workflow file at ${file}`);
      }
    }
    return runHookBatches("actionlint", command, [], [files], env);
  };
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
  if (!regular.length) {
    return;
  }
  const cached = resolveCachedHook(cache, hasPinnedActionlint, plan.configText);
  if (
    runCachedHook(cached, (command, env) =>
      hookExit(runHookBatches("actionlint", command, [], [regular], env)),
    )
  ) {
    return;
  }
  runManagedHook(plan, regular);
}

type PreCommitRunner = { command: string; args: string[] };

function installedPreCommit(
  env: NodeJS.ProcessEnv,
  stock?: HookCache["tool"],
): PreCommitRunner | undefined {
  return [
    { command: "pre-commit", args: [] },
    { command: "python3", args: ["-m", "pre_commit"] },
  ].find(({ command, args }) => {
    const result = spawnSync(command, [...args, "--version"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return (
      result.status === 0 &&
      (stock !== "actionlint" ||
        Number(/^pre-commit (\d+)\./mu.exec(result.stdout)?.[1]) >= ACTIONLINT_MIN_PRE_COMMIT_MAJOR)
    );
  });
}

function bootstrapPreCommit(
  tool: HookCache["tool"],
  env: NodeJS.ProcessEnv,
  invoke: (runner: PreCommitRunner) => void,
) {
  const probe = spawnSync("python3", ["--version"], { env, encoding: "utf8" });
  const missing = `The pinned ${tool} hook needs pre-commit, prek ${PREK_VERSION} or Python 3.10+ with venv support.`;
  if (probe.signal) {
    throw new Error(`python3 stopped by ${probe.signal}`);
  }
  if (probe.status !== 0) {
    return new Error(missing);
  }
  const version = /Python (\d+)\.(\d+)/u.exec(probe.stdout + probe.stderr);
  if (version && (Number(version[1]) < 3 || (version[1] === "3" && Number(version[2]) < 10))) {
    return new Error(`${version[0]} cannot install pre-commit. ${missing}`);
  }
  const release = version?.[1] === "3" && version[2] === "10" ? "4.6.2" : "4.7.0";
  const staged = withPreCommitStage((stage) => {
    const venv = runChecked("python3", ["-m", "venv", stage], undefined, env);
    if (venv?.message) {
      throw new WorkflowFailure(venv);
    }
    if (venv) {
      return new WorkflowFailure({ ...venv, message: `[check-workflows] ${missing}` });
    }
    const python = join(stage, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    const pip = runChecked(
      python,
      ["-m", "pip", "install", "--disable-pip-version-check", `pre-commit==${release}`],
      undefined,
      env,
    );
    if (pip?.message) {
      throw new WorkflowFailure(pip);
    }
    if (pip) {
      return new WorkflowFailure(pip);
    }
    invoke({ command: python, args: ["-m", "pre_commit"] });
    return null;
  });
  if (staged === undefined) {
    throw new Error("Cannot create a private temporary environment for pre-commit.");
  }
  return staged;
}

function checkedConfigPath(bytes: Buffer) {
  if (!readFileSync(configPath).equals(bytes)) {
    throw new Error(`${configPath} changed during the check. Inspect the configuration and rerun.`);
  }
  return configPath;
}

function runConfiguredHook(
  { tool, bytes, matches }: Extract<WorkflowPlan, { kind: "configured" }>,
  files: string[],
) {
  const env = workflowHookEnv(process.env, "configured");
  const selected = files.length ? files : [WORKFLOW_DIR + "/.no-workflows.yml"];
  const selection = () => ["--config", checkedConfigPath(bytes), tool];
  const runner = installedPreCommit(env);
  const local = runner ? undefined : installedPrek(env);
  const invoke = ({ command, args }: PreCommitRunner) =>
    run(command, [...args, "run", ...selection(), "--files", ...selected], env);
  if (runner) {
    return invoke(runner);
  }
  if (!local) {
    const failure = bootstrapPreCommit(tool, env, invoke);
    if (failure) {
      throw failure;
    }
    return;
  }
  const selectors = new Set<string>([tool]);
  for (const { hooks } of matches) {
    for (const hook of hooks) {
      if (hook.id === tool && hook.alias) {
        selectors.add(hook.alias);
      }
    }
  }
  const skipped = new Set<string>();
  const remaining = [...prekSkips].filter((selector) => {
    const id = selector.replace(/^(?:\.\/)*\.?:/u, "");
    if (!selectors.has(id) || (id === selector && (id === "." || /[:/]/u.test(id)))) {
      return true;
    }
    skipped.add(id);
    return false;
  });
  if (skipped.size) {
    const hooks = runPrek(
      local,
      ["list", ...selection(), "--hook-stage", "pre-commit", "--output-format", "json"],
      { ...env, SKIP: remaining.join(","), PREK_QUIET: "0" },
      [],
      tool,
    );
    if (
      skipped.has(tool) ||
      hooks?.every((hook) => skipped.has(hook.id) || (hook.alias && skipped.has(hook.alias)))
    ) {
      return;
    }
  }
  return runPrek(
    local,
    ["run", ...selection(), "--stage", "pre-commit", "--files0-from", "-"],
    env,
    selected,
    tool,
  );
}

type StockPlan = Extract<WorkflowPlan, { kind: "stock" }>;

function installedStockRunner(plan: StockPlan, env: NodeJS.ProcessEnv, warmOnly = false) {
  const inherited = canInheritPreCommitHome(plan.cache);
  if (warmOnly && !inherited) {
    return undefined;
  }
  const runner = installedPreCommit(env, plan.tool);
  return runner && { runner, inherited };
}

function runStockHook(
  plan: StockPlan,
  selected: string[],
  env: NodeJS.ProcessEnv,
  installed: ReturnType<typeof installedStockRunner>,
  { temporaryPrek }: { temporaryPrek?: ReturnType<typeof installedPrek> } = {},
) {
  const { tool, configText } = plan;
  const preCommit = {
    hook: plan.cache,
    check: tool === "actionlint" ? hasPinnedActionlint : probeCachedZizmor,
  };
  const inherited = installed?.inherited;
  const cached =
    temporaryPrek && !inherited ? cachedPreCommitHome(configText, preCommit) : undefined;
  const invoke = (runner: PreCommitRunner) => {
    return withStockHook(
      configText,
      inherited ? "installed" : preCommit,
      ({ home, file }) => {
        const hookEnv = inherited ? env : { ...env, PRE_COMMIT_HOME: home };
        const args = [...runner.args, "run", "--config", file, tool, "--files"];
        const scan = () =>
          runHookBatches(
            "pre-commit",
            runner.command,
            args,
            [selected],
            hookEnv,
            tool === "zizmor",
          );
        const failure = inherited ? scan() : withPrivateHookUmask(process.platform, scan);
        if (failure) {
          throw new WorkflowFailure(failure);
        }
      },
      cached,
    );
  };
  if (installed) {
    return invoke(installed.runner);
  }
  const local = tool === "actionlint" ? temporaryPrek : installedPrek(env);
  if (!local || cached) {
    const unavailable = bootstrapPreCommit(tool, env, invoke);
    if (!unavailable) {
      return;
    }
    if (!local) {
      throw unavailable;
    }
    console.warn("[check-workflows] Cannot bootstrap pre-commit. Using prek in temporary storage.");
  }
  return withStockHook(configText, undefined, ({ home, file }) => {
    env.PREK_HOME = home;

    return runPrek(
      local,
      ["run", "--config", file, tool, "--stage", "pre-commit", "--files0-from", "-"],
      env,
      selected,
      tool,
    );
  });
}

function runInstalledHook(
  plan: StockPlan,
  files: string[],
  env: NodeJS.ProcessEnv,
  warmOnly = false,
) {
  const runner = installedStockRunner(plan, env, warmOnly);
  if (!runner) {
    return undefined;
  }
  runStockHook(plan, files, env, runner);
  return true as const;
}

function runStockBuild(
  plan: StockPlan,
  files: string[],
  scan: (command: string) => void,
  env = workflowHookEnv(process.env, plan.kind),
) {
  const actionlint = plan.tool === "actionlint";
  const unavailable = runCargoTool(
    actionlint ? "prek" : "zizmor",
    actionlint ? PREK_VERSION : ZIZMOR_VERSION,
    scan,
    () => runInstalledHook(plan, files, env),
  );
  if (unavailable) {
    console.warn(`[check-workflows] ${unavailable} Trying the pinned hook.`);
    runStockHook(plan, files, env, undefined);
  }
}

function runManagedHook(plan: StockPlan, files: string[]) {
  const { tool, configText } = plan;
  const env = workflowHookEnv(process.env, "stock");
  const selected = files.length ? files : [WORKFLOW_DIR + "/.no-workflows.yml"];
  if (tool === "zizmor") {
    return runStockHook(plan, selected, env, installedStockRunner(plan, env));
  }
  const local = installedPrek(env);
  const packaged = !local && hasPrekPackage();
  const rejected = new Set<string>();
  const cached = (runner?: typeof local) =>
    cachedPrekConfig(configText, plan.cache, env, rejected, runner);
  const prepare = () => preparePrekConfig(configText, plan.cache, rejected);
  const warm = local || packaged ? cached(local) : undefined;
  const scan = (runner: typeof local) => {
    let config = (runner === local ? warm : cached(runner)) ?? prepare();
    if (config && !runner && !warm) {
      if (!acquireNpmPrek({ ...env, PREK_HOME: config.home })) {
        console.warn("[check-workflows] pnpm could not acquire prek. Trying the pinned hook.");
        return runStockHook(plan, selected, env, undefined);
      }
      config = cached() ?? (rejected.has(config.home) ? prepare() : config);
    }
    if (!config) {
      const installed = installedStockRunner(plan, env);
      if (config === undefined && !installed) {
        throw new Error(
          "Cannot prepare the pinned Go hook. Set PREK_HOME to a private writable directory.",
        );
      }
      console.warn("[check-workflows] No writable prek cache. Trying the pinned hook.");
      return runStockHook(plan, selected, env, installed, { temporaryPrek: runner });
    }
    const args = ["run", "--config", config.file, tool, "--files0-from", "-"];
    runPrek(runner, args, { ...env, PREK_HOME: config.home }, selected, tool);
  };
  if (!local && !packaged) {
    return runStockBuild(plan, selected, (command) => scan({ command, args: [] }), env);
  }
  if (!warm && runInstalledHook(plan, selected, env, Boolean(local))) {
    return;
  }
  scan(local);
}

function runPrek(
  local: ReturnType<typeof installedPrek>,
  args: string[],
  env: NodeJS.ProcessEnv,
  selected: string[],
  tool: HookCache["tool"],
) {
  const spec = prekSpawnSpec(env, args, local);
  return withPrivateHookUmask(process.platform, () => {
    const listing = args[0] === "list";
    const result = spawnSync(spec.command, spec.args, {
      ...spec.options,
      stdio: ["pipe", listing ? "pipe" : "inherit", "inherit"],
      input: listing ? undefined : selected.join("\0") + "\0",
    });
    if (result.error || result.status !== 0) {
      throw new WorkflowFailure({
        status: result.status || 1,
        message:
          result.status === 1 && !result.error
            ? null
            : `[check-workflows] pinned prek ${tool} hook failed: ${result.error?.message ?? result.signal ?? result.status}`,
      });
    }
    if (listing) {
      const hooks = z
        .array(z.object({ id: z.string(), alias: z.string().optional() }))
        .parse(JSON.parse(result.stdout.toString("utf8")));
      if (!hooks.length) {
        throw new Error(`No matching ${tool} hooks run at the pre-commit stage.`);
      }
      return hooks;
    }
    return undefined;
  });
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

async function runZizmor(plan: StockPlan, filenames: string[]) {
  const { cache } = plan;
  const args = stockHooks.zizmor.args;
  const version = `zizmor ${ZIZMOR_VERSION}`;
  const direct = matchesVersion("zizmor", version);
  const limit = filenames.length ? zizmorGroupLimit() : 128 * 1024;
  const cached =
    direct &&
    limit >= 30 * 1024 &&
    chunkFormatFilesForCommand(filenames, ["zizmor", ...args]).length <= 1
      ? undefined
      : resolveCachedHook(cache, direct ? undefined : probeCachedZizmor, plan.configText);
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
    return runStockBuild(plan, filenames, lint);
  }
  const executable = await stageZizmor(platform, downloadTimeoutMs);
  if (typeof executable === "string") {
    lint(executable);
  } else if (typeof executable === "object") {
    const { downloadError } = executable;
    const reason = downloadError instanceof Error ? downloadError.message : String(downloadError);
    console.warn(
      `[check-workflows] Could not fetch the zizmor wheel (${reason}). Trying the pinned hook.`,
    );
    return runManagedHook(plan, filenames);
  } else if (!executable(lint)) {
    throw new Error(
      "Cannot stage verified zizmor. Use a private, writable, executable temporary directory.",
    );
  }
}

function workflowInputs() {
  const workflows = readdirSync(WORKFLOW_DIR, { withFileTypes: true })
    .filter((entry) => /\.ya?ml$/u.test(entry.name))
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const files = workflows.map((entry) => `${WORKFLOW_DIR}/${entry.name}`);
  const regular = files.filter((_, index) => workflows[index]!.isFile());
  const nonFiles = files.filter((_, index) => !workflows[index]!.isFile());
  return { files, regular, nonFiles };
}

try {
  const config = readWorkflowConfig();
  const inputs = workflowInputs();
  const actionlint = workflowPlan(config, "actionlint", ACTIONLINT_REPO, ACTIONLINT_REVISION);
  const zizmor = workflowPlan(config, "zizmor", ZIZMOR_REPO, ZIZMOR_REVISION);
  for (const plan of [actionlint, zizmor]) {
    await runPlan(plan, inputs);
    checkedConfigPath(config.bytes);
  }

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
