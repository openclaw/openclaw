#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { accessSync, constants, type Dirent, readFileSync, readdirSync, statSync } from "node:fs";
import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createPCRE2, EXTRA_FLAGS, FLAGS, type PCRE2 } from "pcre2-wasm";
import { parse } from "yaml";
import { z } from "zod";
import { chunkFormatFilesForCommand } from "./lib/format-command-batches.mts";
import { parseStrictIntegerOption } from "./lib/strict-integer-option.ts";
import identify from "./lib/workflow-file-tags.json" with { type: "json" };
import {
  resolveCachedHook,
  runCachedHook,
  cargoLintTool,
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
const knownTags = new Set(identify.tags);
const filenameTags = new Map(Object.entries(identify.filenameTags));
const typeTags = z.array(
  z.string().refine((tag) => knownTags.has(tag), {
    error: (issue) => `Type tag '${String(issue.input)}' is not recognized`,
  }),
);
const filters = z.object({ files: z.string().optional(), exclude: z.string().optional() });
const workflowConfig = filters.extend({
  fail_fast: z.boolean().default(false),
  default_stages: z.array(z.string()).optional(),
  default_language_version: z.record(z.string(), z.string()).optional(),
  repos: z.array(
    z.object({
      repo: z.string(),
      rev: z.string().optional(),
      hooks: z.array(
        filters.extend({
          id: z.string(),
          alias: z.string().optional(),
          entry: z.string().optional(),
          language: z.string().optional(),
          require_serial: z.boolean().optional(),
          verbose: z.boolean().optional(),
          log_file: z.string().optional(),
          args: z.array(z.string()).optional(),
          pass_filenames: z.boolean().default(true),
          always_run: z.boolean().default(false),
          fail_fast: z.boolean().default(false),
          stages: z.array(z.string()).optional(),
          types: typeTags.default(["yaml"]),
          types_or: typeTags.default([]),
          exclude_types: typeTags.default([]),
          language_version: z.string().optional(),
          additional_dependencies: z.array(z.string()).optional(),
        }),
      ),
    }),
  ),
});

const pythonClasses = {
  w: "\\p{L}\\p{N}_",
  W: "\\W\\p{Mn}\\u203f-\\u2040\\u2054\\ufe33-\\ufe34\\ufe4d-\\ufe4f\\uff3f",
  s: "\\p{White_Space}\\x1c-\\x1f",
  S: "\\x00-\\x08\\x0e-\\x1b\\x21-\\x84\\x86-\\x9f\\xa1-\\u167f\\u1681-\\u1fff\\u200b-\\u2027\\u202a-\\u202e\\u2030-\\u205e\\u2060-\\u2fff\\u3001-\\u{10ffff}",
};
const word = `[${pythonClasses.w}]`;
const boundary = `(?:(?<!${word})(?=${word})|(?<=${word})(?!${word}))`;

function hookPattern(engine: PCRE2, source: string, files: string[]) {
  const verbose = /^\(\?[ims]*x[imsx]*\)/u.test(source);
  let pattern = "";
  let firstMember = -1;
  for (let i = 0; i < source.length; i++) {
    const inClass = firstMember >= 0;
    const char = source[i]!;
    if (char === "\\" && i + 1 < source.length) {
      const next = source[++i]!;
      if (!inClass && (next === "b" || next === "B")) {
        pattern += next === "b" ? boundary : "(?!" + boundary + ")";
      } else if (next === "w" || next === "W" || next === "s" || next === "S") {
        const ranges = pythonClasses[next];
        pattern += inClass ? ranges : "[" + ranges + "]";
      } else {
        pattern += char + next;
      }
    } else if (verbose && !inClass && char === "#") {
      const end = source.indexOf("\n", i);
      if (end < 0) {
        break;
      }
      i = end;
      pattern += "\n";
    } else {
      if (!inClass && char === "[") {
        firstMember = i + (source[i + 1] === "^" ? 2 : 1);
      } else if (char === "]" && i !== firstMember) {
        firstMember = -1;
      }
      pattern += char;
    }
  }
  const matcher = engine.compile(
    pattern,
    FLAGS.UCP | FLAGS.NEVER_BACKSLASH_C,
    EXTRA_FLAGS.ALT_BSUX,
  );
  try {
    return new Set(files.filter((file) => matcher.test(file)));
  } finally {
    matcher.destroy();
  }
}

function workflowType(file: string, entry: Dirent, type: string) {
  if (entry.isSymbolicLink()) {
    return type === "symlink";
  }
  if (entry.isDirectory()) {
    return type === "directory";
  }
  if (entry.isSocket()) {
    return type === "socket";
  }
  if (type === "file" || type === "text" || type === "yaml") {
    return true;
  }
  if (type !== "executable" && type !== "non-executable") {
    for (const part of basename(file).split(".")) {
      const tags = filenameTags.get(part);
      if (tags) {
        return tags.includes(type);
      }
    }
    return false;
  }
  try {
    accessSync(file, constants.X_OK);
    return type === "executable";
  } catch {
    return type === "non-executable";
  }
}

function selectPinnedHooks(
  engine: PCRE2,
  config: z.infer<typeof workflowConfig>,
  repo: string,
  revision: string,
  id: "actionlint" | "zizmor",
  entries: ReadonlyMap<string, Dirent>,
) {
  const files = [...entries.keys()];
  const candidates = config.repos.flatMap((entry) =>
    entry.repo === repo
      ? entry.hooks.filter((hook) => hook.id === id).map((hook) => ({ hook, rev: entry.rev }))
      : [],
  );
  const hooks = candidates.filter(({ hook }) => {
    const stages = hook.stages?.length ? hook.stages : config.default_stages;
    return !stages || stages.some((stage) => stage === "pre-commit" || stage === "commit");
  });
  if (!hooks.length) {
    throw new Error(`No hook with id ${id} in stage pre-commit in ${configPath}`);
  }
  if (hooks.some(({ rev }) => rev !== revision)) {
    throw new Error(`Update the pinned ${id} runtime to match ${configPath}`);
  }
  return hooks.flatMap(({ hook }) => {
    const patterns = (key: "files" | "exclude") => {
      const result = [];
      for (const pattern of [config[key], hook[key]]) {
        if (pattern !== undefined) {
          try {
            result.push(hookPattern(engine, pattern, files));
          } catch (error) {
            throw new Error(`Invalid ${key} pattern for ${id} in ${configPath}`, { cause: error });
          }
        }
      }
      return result;
    };
    const include = patterns("files");
    const exclude = patterns("exclude");
    const skipped = process.env.SKIP?.split(",").some((value) => {
      const token = value.trim();
      return token.length > 0 && (token === id || token === hook.alias);
    });
    if (skipped) {
      return [];
    }
    const selected = files.filter((name) => {
      const entry = entries.get(name)!;
      const matches = (type: string) => workflowType(name, entry, type);
      return (
        include.every((pattern) => pattern.has(name)) &&
        !exclude.some((pattern) => pattern.has(name)) &&
        hook.types.every(matches) &&
        (!hook.types_or.length || hook.types_or.some(matches)) &&
        !hook.exclude_types.some(matches)
      );
    });
    const languageVersion =
      hook.language_version && hook.language_version !== "default"
        ? hook.language_version
        : config.default_language_version?.[
            hook.language ?? (id === "zizmor" ? "python" : "golang")
          ];
    if (!hook.always_run && !selected.length) {
      return [];
    }
    return [
      {
        failFast: config.fail_fast || hook.fail_fast,
        overrides: {
          entry: hook.entry,
          language: hook.language,
          require_serial: hook.require_serial,
          verbose: hook.verbose,
          log_file: hook.log_file,
        },
        passFilenames: hook.pass_filenames,
        selected,
        filenames: hook.pass_filenames ? selected : [],
        cache: {
          repo,
          revision,
          tool: id,
          languageVersion,
          dependencies: hook.additional_dependencies,
          args: hook.args,
        },
      },
    ];
  });
}

type SelectedHook = ReturnType<typeof selectPinnedHooks>[number];

function workflowDigest(file: string) {
  if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
    return hash("sha256", readFileSync(file));
  }
  return null;
}

async function runHooks(
  hooks: SelectedHook[],
  runHook: (hook: SelectedHook) => void | Promise<void>,
) {
  let firstFailure: WorkflowFailure | undefined;
  for (const hook of hooks) {
    try {
      const customized = Object.values(hook.overrides).some((value) => value !== undefined);
      const mutating =
        hook.cache.tool === "zizmor" &&
        hook.cache.args?.some((arg) => arg === "--fix" || arg.startsWith("--fix="));
      if (customized || mutating) {
        const before = hook.selected.map(workflowDigest);
        runManagedHook(hook, "configured");
        if (hook.selected.some((file, index) => workflowDigest(file) !== before[index])) {
          console.error(
            `[check-workflows] ${hook.cache.tool} changed workflow files. Inspect the changes and rerun.`,
          );
          throw new WorkflowFailure({ message: null, status: 1 });
        }
      } else {
        await runHook(hook);
      }
    } catch (error) {
      if (!(error instanceof WorkflowFailure) || error.message || hook.failFast) {
        throw error;
      }
      firstFailure ??= error;
    }
  }
  if (firstFailure) {
    throw firstFailure;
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

function runActionlint(hook: SelectedHook) {
  const { filenames, cache } = hook;
  const lint = (command: string, env?: NodeJS.ProcessEnv) =>
    runHookBatches("actionlint", command, cache.args ?? [], [filenames], env);
  if (!cache.dependencies?.length) {
    const direct = hasPinnedActionlint()
      ? lint("actionlint")
      : goActionlint(ACTIONLINT_REVISION, hasPinnedActionlint, lint);
    if (direct !== undefined) {
      if (direct) {
        throw new WorkflowFailure(direct);
      }
      return;
    }
  }
  const cached = resolveCachedHook(cache, hasPinnedActionlint);
  if (runCachedHook(cached, (command, env) => hookExit(lint(command, env)))) {
    return;
  }
  runManagedHook(hook, "go");
}

function runManagedHook(
  { selected, cache, passFilenames, overrides }: SelectedHook,
  mode: "go" | "configured",
) {
  const config = JSON.stringify({
    repos: [
      {
        repo: cache.repo,
        rev: cache.revision,
        hooks: [
          {
            id: cache.tool,
            ...overrides,
            files: "",
            types: [],
            always_run: true,
            pass_filenames: passFilenames && selected.length > 0,
            args: cache.args,
            language_version: cache.languageVersion,
            additional_dependencies: cache.dependencies,
          },
        ],
      },
    ],
  });
  const { home, file } =
    mode === "go" ? preparePrekConfig(config, cache) : prepareConfiguredHook(config);
  const runnerArgs = ["run", "--config", file, cache.tool];
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (["PREK_BINARY", "PREK_HOME", "PREK_SKIP", "SKIP"].includes(name)) {
      delete env[key];
    }
  }
  env.PREK_HOME = home;
  let local = installedPrek(env);
  if (mode === "configured" && !local) {
    env.PRE_COMMIT_HOME = home;
    const inputs = selected.length ? selected : [configPath];
    const failure = runChecked("pre-commit", [...runnerArgs, "--files", ...inputs], undefined, env);
    if (failure?.message) {
      const reason = cache.dependencies?.length ? "additional_dependencies" : "overrides";
      throw new Error(
        `${cache.tool} ${reason} need installed prek ${PREK_VERSION} or pre-commit. ${failure.message}`,
      );
    }
    hookExit(failure);
    return;
  }
  const args = [...runnerArgs, "--files0-from", "-"];
  if (!local && !hasPrekPackage()) {
    local = { command: cargoLintTool("prek", PREK_VERSION), args: [] };
  }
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
      input: selected.length ? selected.join("\0") + "\0" : "",
    });
    if (result.error || result.status !== 0) {
      throw new WorkflowFailure({
        status: result.status ?? 1,
        message:
          result.status === 1 && !result.error
            ? null
            : `[check-workflows] pinned prek ${cache.tool} hook failed: ${result.error?.message ?? result.signal ?? result.status}`,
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

async function runZizmor(hook: SelectedHook) {
  const { filenames, cache } = hook;
  const args = cache.args ?? ["--no-progress"];
  const version = `zizmor ${ZIZMOR_VERSION}`;
  const direct = !cache.dependencies?.length && matchesVersion("zizmor", version);
  const limit = filenames.length ? zizmorGroupLimit() : 128 * 1024;
  const cached =
    direct &&
    limit >= 30 * 1024 &&
    chunkFormatFilesForCommand(filenames, ["zizmor", ...args]).length <= 1
      ? undefined
      : resolveCachedHook(cache, direct ? undefined : (file) => matchesVersion(file, version));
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
  if (cache.dependencies?.length) {
    runManagedHook(hook, "configured");
    return;
  }
  const platform = zizmorWheel();
  const executable = platform
    ? await stageZizmor(platform, downloadTimeoutMs)
    : cargoLintTool("zizmor", ZIZMOR_VERSION);
  if (typeof executable === "string") {
    lint(executable);
  } else if (!executable(lint)) {
    throw new Error(
      "Cannot stage verified zizmor. Use a private, writable, executable temporary directory.",
    );
  }
}

try {
  const config = workflowConfig.parse(parse(readFileSync(configPath, "utf8")));
  const workflows = new Map(
    readdirSync(WORKFLOW_DIR, { withFileTypes: true })
      .filter((entry) => /\.ya?ml$/u.test(entry.name))
      .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((entry) => [`${WORKFLOW_DIR}/${entry.name}`, entry] as const),
  );
  const engine = await createPCRE2();
  const actionlint = selectPinnedHooks(
    engine,
    config,
    ACTIONLINT_REPO,
    ACTIONLINT_REVISION,
    "actionlint",
    workflows,
  );
  const zizmor = selectPinnedHooks(
    engine,
    config,
    ZIZMOR_REPO,
    ZIZMOR_REVISION,
    "zizmor",
    workflows,
  );
  await runHooks(actionlint, runActionlint);
  await runHooks(zizmor, runZizmor);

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
