#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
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
) {
  const result = spawnSync(command, args, {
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
  default_language_version: z
    .object({ python: z.string().optional(), golang: z.string().optional() })
    .optional(),
  repos: z.array(
    z.object({
      repo: z.string(),
      rev: z.string().optional(),
      hooks: z.array(
        filters.extend({
          id: z.string(),
          args: z.array(z.string()).optional(),
          pass_filenames: z.boolean().default(true),
          always_run: z.boolean().default(false),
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

const pythonSpaces = {
  s: "\\p{White_Space}\\x1c-\\x1f",
  S: "\\x00-\\x08\\x0e-\\x1b\\x21-\\x84\\x86-\\x9f\\xa1-\\u167f\\u1681-\\u1fff\\u200b-\\u2027\\u202a-\\u202e\\u2030-\\u205e\\u2060-\\u2fff\\u3001-\\u{10ffff}",
};
const unicodeWord = "\\p{L}\\p{N}_";
const word = `[${unicodeWord}]`;
const boundary = `(?:(?<!${word})(?=${word})|(?<=${word})(?!${word}))`;

function hookPattern(source: string) {
  const flags = /^\(\?([imsx]+)\)/u.exec(source);
  const mode = flags?.[1] ?? "";
  const pattern = source.slice(flags?.[0].length ?? 0);
  const verbose = mode.includes("x");
  let compact = "";
  let inClass = false;
  const hasReferences = /\\[1-9]|\(\?P=/u.test(pattern);
  const names = new Map<string, number>();
  const groups: number[] = [];
  let captures = 0;
  const capture = (name?: string) => {
    const id = ++captures;
    if (name) {
      if (names.has(name)) {
        throw new Error("Duplicate Python group name");
      }
      names.set(name, id);
    }
    if (!hasReferences) {
      groups.push(0);
      return "(";
    }
    groups.push(id);
    return "(?:(?<g" + id + ">";
  };
  const reference = (id: number | undefined) => {
    if (!id || id > captures || groups.includes(id)) {
      throw new Error("Invalid Python group reference");
    }
    // JS lets a skipped group match empty. A capture on a nonempty workflow
    // path always sees a neighbor, even if the capture itself was empty.
    // Only a skipped group can replay both markers at the end of the path.
    const neighbors = "\\k<prev" + id + ">\\k<next" + id + ">";
    const participated = "(?=[\\s\\S]*$(?!" + neighbors + "))";
    return "(?:" + participated + "\\k<g" + id + ">)";
  };
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "\\" && i + 1 < pattern.length) {
      const next = pattern[++i]!;
      if (!inClass && /[1-9]/u.test(next)) {
        const digits = /[0-9]/u.test(pattern[i + 1] ?? "") ? next + pattern[++i] : next;
        compact += reference(Number(digits));
      } else if (!inClass && next === "A") {
        compact += "(?<![\\s\\S])";
      } else if (!inClass && (next === "Z" || next === "z")) {
        compact += "(?![\\s\\S])";
      } else if (!inClass && (next === "b" || next === "B")) {
        compact += next === "b" ? boundary : `(?!${boundary})`;
      } else if (next === "w" || next === "W") {
        if (inClass && next === "W") {
          throw new Error("Use a negated word class instead of nested \\W");
        }
        compact += inClass ? unicodeWord : `[${next === "W" ? "^" : ""}${unicodeWord}]`;
      } else if (next === "s" || next === "S") {
        const ranges = pythonSpaces[next];
        compact += inClass ? ranges : `[${ranges}]`;
      } else if (next === "d" || next === "D") {
        compact += next === "d" ? "\\p{Nd}" : "\\P{Nd}";
      } else {
        compact += /[ \t\v\f\r\n#]/u.test(next) ? next : char + next;
      }
    } else if (!inClass && pattern.startsWith("(?P", i)) {
      const group =
        /^\(\?P(?:<([_\p{XID_Start}]\p{XID_Continue}*)>|=([_\p{XID_Start}]\p{XID_Continue}*)\))/u.exec(
          pattern.slice(i),
        );
      if (!group) {
        throw new Error("Invalid Python group name");
      }
      compact += group[1] ? capture(group[1]) : reference(names.get(group[2]!));
      i += group[0].length - 1;
    } else if (!inClass && char === "(") {
      if (pattern[i + 1] === "?") {
        groups.push(0);
        compact += char;
      } else {
        compact += capture();
      }
    } else if (!inClass && char === ")") {
      const id = groups.pop();
      compact += ")";
      if (id) {
        compact += "(?<=(?<prev" + id + ">[\\s\\S]?))(?=(?<next" + id + ">[\\s\\S]?)))";
      }
    } else if (verbose && !inClass && char === "#") {
      const end = pattern.indexOf("\n", i);
      if (end < 0) {
        break;
      }
      i = end;
    } else if (!verbose || inClass || !/[ \t\v\f\r\n]/u.test(char)) {
      if (char === "[" || char === "]") {
        inClass = char === "[";
      }
      compact += char;
    }
  }
  return new RegExp(compact, mode.replace("x", "") + "u");
}

function workflowType(file: string, type: string) {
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

function selectPinnedHook(
  config: z.infer<typeof workflowConfig>,
  repo: string,
  revision: string,
  id: "actionlint" | "zizmor",
  files: string[],
) {
  const definition = config.repos.find((entry) => entry.repo === repo);
  const hook = definition?.hooks.find((entry) => entry.id === id);
  if (!hook || definition?.rev !== revision) {
    throw new Error(`Update the pinned ${id} runtime to match ${configPath}`);
  }
  const patterns = (key: "files" | "exclude") => {
    const result = [];
    for (const pattern of [config[key], hook[key]]) {
      if (pattern !== undefined) {
        try {
          result.push(hookPattern(pattern));
        } catch (error) {
          throw new Error(`Invalid ${key} pattern for ${id} in ${configPath}`, { cause: error });
        }
      }
    }
    return result;
  };
  const include = patterns("files");
  const exclude = patterns("exclude");
  const skipped = process.env.SKIP?.split(",").some((value) => value.trim() === id);
  const selected = skipped
    ? []
    : files.filter((name) => {
        const matches = (type: string) => workflowType(name, type);
        return (
          include.every((pattern) => pattern.test(name)) &&
          !exclude.some((pattern) => pattern.test(name)) &&
          hook.types.every(matches) &&
          (!hook.types_or.length || hook.types_or.some(matches)) &&
          !hook.exclude_types.some(matches)
        );
      });
  const languageVersion =
    hook.language_version && hook.language_version !== "default"
      ? hook.language_version
      : config.default_language_version?.[id === "zizmor" ? "python" : "golang"];
  if (skipped || (!hook.always_run && !selected.length)) {
    return undefined;
  }
  return {
    args: hook.args,
    passFilenames: hook.pass_filenames,
    selected,
    filenames: hook.pass_filenames ? selected : [],
    cache: {
      repo,
      revision,
      tool: id,
      languageVersion,
      dependencies: hook.additional_dependencies,
    },
  };
}

type SelectedHook = ReturnType<typeof selectPinnedHook>;

function zizmorGroupLimit() {
  if (process.platform === "win32") {
    return 30 * 1024;
  }
  const cap = 128 * 1024;
  let available = hostArgumentLimit() - 2048;
  for (const [key, value] of Object.entries(process.env)) {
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
) {
  if (!groups.length || !groups[0]?.length) {
    return runChecked(command, args);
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
      const failure = runChecked(command, [...args, ...batch], deferEmpty);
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
  if (!hook) {
    return;
  }
  const { args: hookArgs, selected, filenames, cache } = hook;
  const lint = (command: string) =>
    runHookBatches("actionlint", command, hookArgs ?? [], [filenames]);
  const direct = hasPinnedActionlint()
    ? lint("actionlint")
    : goActionlint(ACTIONLINT_REVISION, hasPinnedActionlint, lint);
  if (direct !== undefined) {
    if (direct) {
      throw new WorkflowFailure(direct);
    }
    return;
  }
  const cached = resolveCachedHook(cache, hasPinnedActionlint);
  if (runCachedHook(cached, (command) => hookExit(lint(command)))) {
    return;
  }
  const config = {
    repos: [
      {
        repo: ACTIONLINT_REPO,
        rev: ACTIONLINT_REVISION,
        hooks: [
          {
            id: "actionlint",
            files: "",
            types: [],
            always_run: true,
            pass_filenames: hook.passFilenames,
            args: hookArgs,
            language_version: cache.languageVersion,
            additional_dependencies: cache.dependencies,
          },
        ],
      },
    ],
  };
  runPrek(JSON.stringify(config), selected);
}

function runPrek(config: string, selected: string[]) {
  const { home, file } = preparePrekConfig(config);
  const args = ["run", "--config", file, "actionlint", "--files0-from", "-"];
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (["PREK_BINARY", "PREK_HOME", "PREK_SKIP", "SKIP"].includes(name)) {
      delete env[key];
    }
  }
  env.PREK_HOME = home;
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
    input: selected.length ? selected.join("\0") + "\0" : "",
  });
  if (result.error || result.status !== 0) {
    throw new WorkflowFailure({
      status: result.status ?? 1,
      message: `[check-workflows] pinned prek Go hook failed: ${result.error?.message ?? result.status}`,
    });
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
  if (!hook) {
    return;
  }
  const { args: hookArgs, filenames, cache } = hook;
  const args = hookArgs ?? ["--no-progress"];
  const version = `zizmor ${ZIZMOR_VERSION}`;
  const direct = matchesVersion("zizmor", version);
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
    limit,
    (arg) => (process.platform === "win32" ? arg.length : Buffer.byteLength(arg)) + 1,
  );
  const lint = (command: string) => hookExit(runHookBatches("zizmor", command, args, groups));
  if (direct) {
    lint("zizmor");
    return;
  }
  if (runCachedHook(cached, lint)) {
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
  const workflows = readdirSync(WORKFLOW_DIR)
    .filter((file) => /^.+\.ya?ml$/su.test(file))
    .toSorted()
    .map((file) => `${WORKFLOW_DIR}/${file}`)
    .filter((file) => lstatSync(file).isFile());
  const actionlint = selectPinnedHook(
    config,
    ACTIONLINT_REPO,
    ACTIONLINT_REVISION,
    "actionlint",
    workflows,
  );
  const zizmor = selectPinnedHook(config, ZIZMOR_REPO, ZIZMOR_REVISION, "zizmor", workflows);
  runActionlint(actionlint);
  await runZizmor(zizmor);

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
