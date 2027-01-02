import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isNodeRuntime, resolveRuntimeScriptPosition } from "../../daemon/runtime-binary.js";
import { normalizeExecutableToken } from "../exec-wrapper-resolution.js";

export type InterpreterInlineEvalHit = {
  executable: string;
  normalizedExecutable: string;
  flag: string;
  argv: string[];
};

type PrefixFlagSpec = {
  label: string;
  prefix: string;
};

type AbbreviatedFlagSpec = {
  full: string;
  min: string;
};

type InterpreterFlagSpec = {
  names: readonly string[];
  exactFlags: ReadonlySet<string>;
  rawExactFlags?: ReadonlySet<string>;
  abbreviatedFlags?: readonly AbbreviatedFlagSpec[];
  joinedExactFlags?: ReadonlySet<string>;
  joinedFlagDenyExact?: ReadonlySet<string>;
  joinedFlagDenyPrefixes?: readonly string[];
  prefixFlags?: readonly PrefixFlagSpec[];
  valueFlags?: readonly {
    flag: string;
    matches: (value: string) => boolean;
  }[];
  shortClusterFlags?: readonly ShortClusterFlagSpec[];
  scanPastDoubleDash?: boolean;
};

type ShortClusterFlagSpec = {
  label: string;
  flag: string;
  prefixChars: string;
  allowNumericRecordSeparator?: boolean;
  numericValuePrefixChars?: string;
};

type PositionalInterpreterSpec = {
  names: readonly string[];
  fileFlags?: ReadonlySet<string>;
  fileFlagPrefixes?: readonly string[];
  exactValueFlags?: ReadonlySet<string>;
  flag: "<command>" | "<program>";
};

const VERSION_SUFFIX_PATTERN = /-?\d+(?:\.\d+)*$/;

const FLAG_INTERPRETER_INLINE_EVAL_SPECS: readonly InterpreterFlagSpec[] = [
  {
    names: ["node", "nodejs", "bun", "deno"],
    exactFlags: new Set(["-e", "--eval", "-p", "--print"]),
  },
  {
    names: ["awk", "gawk", "mawk", "nawk"],
    exactFlags: new Set(["-e", "--source"]),
    abbreviatedFlags: [{ full: "--source", min: "--s" }],
  },
  {
    names: ["ruby"],
    exactFlags: new Set(["-e"]),
    shortClusterFlags: [
      {
        label: "-e",
        flag: "e",
        prefixChars: "SUWacdlnpsvw",
        allowNumericRecordSeparator: true,
        numericValuePrefixChars: "W",
      },
    ],
  },
  {
    names: ["perl"],
    exactFlags: new Set(["-e", "-E"]),
    shortClusterFlags: ["e", "E"].map((flag) => ({
      label: "-e",
      flag,
      prefixChars: "STWXUVacdflnpstuw",
      allowNumericRecordSeparator: true,
      numericValuePrefixChars: "l",
    })),
  },
  {
    names: ["php"],
    exactFlags: new Set(["-r"]),
    rawExactFlags: new Set(["-B", "-E", "-R"]),
  },
  { names: ["r", "rscript"], exactFlags: new Set(["-e"]) },
  {
    names: ["elixir", "iex"],
    exactFlags: new Set(["-e", "--eval", "--rpc-eval"]),
    joinedExactFlags: new Set(),
  },
  { names: ["guile"], exactFlags: new Set(["-c", "-e"]), joinedExactFlags: new Set() },
  {
    names: ["groovy"],
    exactFlags: new Set(["-e"]),
    joinedFlagDenyExact: new Set(["-encoding"]),
    joinedFlagDenyPrefixes: ["-encoding="],
    shortClusterFlags: [
      {
        label: "-e",
        flag: "e",
        prefixChars: "np",
      },
    ],
  },
  {
    names: ["scala", "scala-cli"],
    exactFlags: new Set([
      "-e",
      "--script-snippet",
      "--execute-script",
      "--execute-sc",
      "--execute-scala-script",
      "--scala-snippet",
      "--execute-scala",
      "--java-snippet",
      "--execute-java",
      "--markdown-snippet",
      "--md-snippet",
      "--execute-markdown",
      "--execute-md",
    ]),
    joinedExactFlags: new Set(),
  },
  { names: ["clojure", "clj"], exactFlags: new Set(["-e", "--eval"]), joinedExactFlags: new Set() },
  {
    names: ["raku", "perl6"],
    exactFlags: new Set(["-e"]),
    joinedExactFlags: new Set(["-e"]),
    shortClusterFlags: [
      {
        label: "-e",
        flag: "e",
        prefixChars: "np",
      },
    ],
  },
  { names: ["ghc", "ghci"], exactFlags: new Set(["-e"]), joinedExactFlags: new Set() },
  {
    names: ["erl", "werl"],
    exactFlags: new Set(["-eval", "-run", "-s"]),
    joinedExactFlags: new Set(),
  },
  {
    names: ["gdb", "gdb-multiarch"],
    exactFlags: new Set([
      "-ex",
      "-iex",
      "-eiex",
      "-eval-command",
      "--eval-command",
      "-init-eval-command",
      "--init-eval-command",
      "-early-init-eval-command",
      "--early-init-eval-command",
    ]),
    abbreviatedFlags: [
      { full: "-eval-command", min: "-ev" },
      { full: "--eval-command", min: "--ev" },
      { full: "-init-eval-command", min: "-init-e" },
      { full: "--init-eval-command", min: "--init-e" },
      {
        full: "-early-init-eval-command",
        min: "-early-init-e",
      },
      {
        full: "--early-init-eval-command",
        min: "--early-init-e",
      },
    ],
    prefixFlags: [
      { label: "-ex", prefix: "-ex=" },
      { label: "-iex", prefix: "-iex=" },
      { label: "-eiex", prefix: "-eiex=" },
      { label: "-eval-command", prefix: "-eval-command=" },
      { label: "-init-eval-command", prefix: "-init-eval-command=" },
      { label: "-early-init-eval-command", prefix: "-early-init-eval-command=" },
    ],
  },
  { names: ["expect"], exactFlags: new Set(["-c"]) },
  { names: ["lua"], exactFlags: new Set(["-e"]) },
  { names: ["osascript"], exactFlags: new Set(["-e"]) },
  {
    names: ["find"],
    exactFlags: new Set(["-exec", "-execdir", "-ok", "-okdir"]),
    scanPastDoubleDash: true,
  },
  {
    names: ["git"],
    exactFlags: new Set(["--upload-pack", "--receive-pack", "--exec"]),
    valueFlags: [
      { flag: "-c", matches: (value) => isGitCommandConfig(value, false) },
      { flag: "--config-env", matches: (value) => isGitCommandConfig(value, true) },
    ],
  },
  {
    names: ["make", "gmake"],
    exactFlags: new Set(["-f", "--file", "--makefile", "--eval"]),
    rawExactFlags: new Set(["-E"]),
    abbreviatedFlags: [{ full: "--eval", min: "--ev" }],
    prefixFlags: [{ label: "-f", prefix: "-f" }],
  },
  {
    names: ["sed", "gsed"],
    exactFlags: new Set(),
    rawExactFlags: new Set(["-e"]),
  },
];

const POSITIONAL_INTERPRETER_INLINE_EVAL_SPECS: readonly PositionalInterpreterSpec[] = [
  {
    names: ["awk", "gawk", "mawk", "nawk"],
    fileFlags: new Set(["-f", "--file"]),
    fileFlagPrefixes: ["-f", "--file="],
    exactValueFlags: new Set([
      "-f",
      "--file",
      "-F",
      "--field-separator",
      "-v",
      "--assign",
      "-i",
      "--include",
      "-l",
      "--load",
      "-W",
    ]),
    flag: "<program>",
  },
  {
    names: ["xargs"],
    exactValueFlags: new Set([
      "-a",
      "--arg-file",
      "-d",
      "--delimiter",
      "-E",
      "-I",
      "-L",
      "--max-lines",
      "-n",
      "--max-args",
      "-P",
      "--max-procs",
      "-s",
      "--max-chars",
    ]),
    flag: "<command>",
  },
  {
    names: ["sed", "gsed"],
    fileFlags: new Set(["-f", "--file"]),
    fileFlagPrefixes: ["-f", "--file="],
    exactValueFlags: new Set(["-f", "--file", "-l", "--line-length"]),
    flag: "<program>",
  },
];

const INTERPRETER_ALLOWLIST_NAMES = new Set(
  FLAG_INTERPRETER_INLINE_EVAL_SPECS.flatMap((entry) => entry.names).concat(
    POSITIONAL_INTERPRETER_INLINE_EVAL_SPECS.flatMap((entry) => entry.names),
    "julia",
    "python",
    "pypy",
  ),
);

export function interpreterNameVariants(value: string): readonly string[] {
  const stripped = value.replace(VERSION_SUFFIX_PATTERN, "");
  return stripped === value || stripped.length < 2 ? [value] : [value, stripped];
}

export const PYTHON_EXECUTABLE = /^(?:python|pypy)(?:\d+(?:\.\d+)*t?)?$/;

export function isLuaRuntime(executable: string): boolean {
  return interpreterNameVariants(normalizeExecutableToken(executable)).some(
    (name) => name === "lua" || name === "luajit",
  );
}

function createInlineEvalHit(
  executable: string,
  argv: string[],
  flag: string,
): InterpreterInlineEvalHit {
  return {
    executable,
    normalizedExecutable: normalizeExecutableToken(executable),
    flag,
    argv,
  };
}

function isGitCommandConfig(value: string, fromEnv: boolean): boolean {
  const separator = value.indexOf("=");
  if (separator < 0) {
    return false;
  }
  const key = normalizeLowercaseStringOrEmpty(value.slice(0, separator));
  return (
    /^core\.(?:pager|sshcommand|editor|fsmonitor|hookspath)$/.test(key) ||
    (key.startsWith("alias.") && key.length > 6 && (fromEnv || value[separator + 1] === "!"))
  );
}

function matchValueFlag(
  spec: InterpreterFlagSpec,
  token: string,
  nextToken: string | undefined,
): string | null {
  for (const { flag, matches } of spec.valueFlags ?? []) {
    const prefix = flag.startsWith("--") ? `${flag}=` : flag;
    const value =
      token === flag
        ? nextToken
        : token.startsWith(prefix)
          ? token.slice(prefix.length)
          : undefined;
    if (value !== undefined && matches(value)) {
      return flag;
    }
  }
  return null;
}

function matchAbbreviatedFlag(spec: InterpreterFlagSpec, lower: string): string | null {
  const optionName = lower.split("=", 1)[0] ?? lower;
  for (const flag of spec.abbreviatedFlags ?? []) {
    if (
      optionName.length >= flag.min.length &&
      flag.full.startsWith(optionName) &&
      flag.min.startsWith(optionName.slice(0, flag.min.length))
    ) {
      return flag.full;
    }
  }
  return null;
}

function matchJoinedExactFlag(
  spec: InterpreterFlagSpec,
  token: string,
  lower: string,
): string | null {
  if (
    spec.joinedFlagDenyExact?.has(lower) === true ||
    spec.joinedFlagDenyPrefixes?.some((prefix) => lower.startsWith(prefix)) === true
  ) {
    return null;
  }
  for (const flag of spec.exactFlags) {
    if (flag.startsWith("--")) {
      const prefix = `${flag}=`;
      if (lower.startsWith(prefix) && lower.length > prefix.length) {
        return flag;
      }
    }
  }
  return matchJoinedShortFlag(spec.joinedExactFlags ?? spec.exactFlags, token);
}

function matchJoinedShortFlag(
  flags: Iterable<string>,
  token: string,
  preserveCase = false,
): string | null {
  for (const flag of flags) {
    if (/^-[A-Za-z]$/.test(flag) && token.startsWith(flag) && token.length > flag.length) {
      return preserveCase ? flag : normalizeLowercaseStringOrEmpty(flag);
    }
  }
  return null;
}

function matchShortClusterFlag(spec: InterpreterFlagSpec, token: string): string | null {
  if (!token.startsWith("-") || token.startsWith("--")) {
    return null;
  }
  for (const clusterFlag of spec.shortClusterFlags ?? []) {
    const index = token.indexOf(clusterFlag.flag, 2);
    if (index < 2) {
      continue;
    }
    const prefix = token.slice(1, index);
    if (isShortClusterPrefixAllowed(clusterFlag, prefix)) {
      return clusterFlag.label;
    }
  }
  return null;
}

function isShortClusterPrefixAllowed(clusterFlag: ShortClusterFlagSpec, prefix: string): boolean {
  for (let index = 0; index < prefix.length; index += 1) {
    const char = prefix[index] ?? "";
    if (clusterFlag.prefixChars.includes(char)) {
      if (clusterFlag.numericValuePrefixChars?.includes(char) !== true) {
        continue;
      }
    } else if (!(clusterFlag.allowNumericRecordSeparator === true && char === "0")) {
      return false;
    }
    while (/^[0-9]$/.test(prefix[index + 1] ?? "")) {
      index += 1;
    }
  }
  return true;
}

export function resolveProgramFile(
  argv: string[],
  executable: string,
  context: {
    sourceArgv: string[];
    resolvedExecutable?: string;
    env?: NodeJS.ProcessEnv;
    unknownInheritedEnv?: boolean;
    prelude?: string;
    changedAwkPath?: boolean;
    expands?: (index: number) => boolean;
  },
): { index: number; file: string } | null | "ambiguous" | "search" | "multiple" {
  const spec = POSITIONAL_INTERPRETER_INLINE_EVAL_SPECS.find(
    (entry) => entry.flag === "<program>" && entry.names.includes(executable),
  );
  if (!spec) {
    return null;
  }
  const awk = spec.names.includes("awk");
  const searchesAwkPath = awk && (executable !== "mawk" || context.resolvedExecutable !== "mawk");
  let program: { index: number; file: string } | null = null;
  let backupSuffix = -1;
  let multiple = false;
  for (let index = 1; index < argv.length; index++) {
    const token = argv[index] ?? "";
    if (token === "--") {
      if (index === backupSuffix) {
        return "ambiguous";
      }
      break;
    }
    if (/^[-*?[{^]/u.test(token) && context.expands?.(index)) {
      return "ambiguous";
    }
    if (!token.startsWith("-")) {
      continue;
    }
    let flag = token;
    let value: string | undefined;
    if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      if (equals !== -1) {
        flag = token.slice(0, equals);
        value = token.slice(equals + 1);
      }
    } else {
      for (let offset = 1; offset < token.length; offset++) {
        flag = "-" + token[offset];
        if (awk ? /^-[dDLop]$/u.test(flag) : flag === "-i") {
          if (executable === "sed" && offset + 1 === token.length) {
            backupSuffix = index + 1;
          }
          break;
        }
        if (flag === "-e" || (awk && flag === "-E") || spec.exactValueFlags?.has(flag)) {
          if (
            offset > 1 &&
            (flag === "-f" || flag === "-E") &&
            (awk || !/^[EHabnrsuz]+$/u.test(token.slice(1, offset)))
          ) {
            return "ambiguous";
          }
          if (executable === "sed" && flag === "-l" && token.slice(offset + 1).includes("f")) {
            return "ambiguous";
          }
          value = token.slice(offset + 1) || undefined;
          break;
        }
      }
    }
    if (
      flag.startsWith("--") &&
      [
        ...(spec.exactValueFlags ?? []),
        ...(awk ? ["--exec", "--source", "--debug"] : ["--expression"]),
      ].some((name) => name !== flag && name.startsWith(flag))
    ) {
      return "ambiguous";
    }
    const library = awk && (flag === "-i" || flag === "--include");
    if (
      awk &&
      (["-W", "-l", "--load", "-D", "--debug"].includes(flag) || (library && executable !== "gawk"))
    ) {
      return "ambiguous";
    }
    const last = awk && (flag === "-E" || flag === "--exec");
    if (last && executable !== "gawk") {
      return "ambiguous";
    }
    const separateValue =
      value === undefined &&
      (flag === "-e" ||
        flag === (awk ? "--source" : "--expression") ||
        spec.exactValueFlags?.has(flag));
    if (
      separateValue &&
      argv[index + 1]?.startsWith("-") &&
      (index === backupSuffix ||
        (executable === "sed" && flag === "-l") ||
        (awk && executable !== "gawk" && token !== "-F" && token !== "-v" && token !== "-f"))
    ) {
      return "ambiguous";
    }
    if (!library && !last && !spec.fileFlags?.has(flag)) {
      if (separateValue) {
        index++;
        if (context.expands?.(index)) {
          return "ambiguous";
        }
      }
      continue;
    }
    const file = value ?? argv[++index];
    if (
      !file ||
      file === "-" ||
      ((program || multiple || library) && context.expands?.(index)) ||
      (program && context.expands?.(program.index))
    ) {
      return "ambiguous";
    }
    if (
      searchesAwkPath &&
      !file.includes("/") &&
      (context.changedAwkPath ||
        context.unknownInheritedEnv ||
        (context.env ?? process.env).AWKPATH ||
        /(?:^|\s)AWKPATH\+?=/u.test(context.prelude ?? "") ||
        context.sourceArgv
          .slice(0, context.sourceArgv.length - argv.length)
          .some((arg) => arg.startsWith("AWKPATH=")))
    ) {
      return "search";
    }
    if (library) {
      multiple = true;
      continue;
    }
    multiple ||= program !== null;
    program = { index, file };
    if (last) {
      break;
    }
  }
  if (multiple && !program) {
    return "ambiguous";
  }
  return multiple ? "multiple" : program;
}

const JULIA_VALUE_OPTIONS = new Set([
  "-t",
  "--threads",
  "-p",
  "--procs",
  "-C",
  "--cpu-target",
  "-H",
  "--home",
  "-O",
  "-g",
  "--startup-file",
  "--history-file",
  "--color",
  "--banner",
  "--compile",
  "--inline",
  "--check-bounds",
  "--compiled-modules",
  "--depwarn",
  "--warn-overwrite",
  "--warn-scope",
  "--gcthreads",
  "--handle-signals",
  "--heap-size-hint",
  "--pkgimages",
  "--sysimage-native-code",
  "--trace-compile",
]);
const JULIA_SWITCHES = new Set([
  "--project",
  "--optimize",
  "--min-optlevel",
  "--debug-info",
  "--code-coverage",
  "--track-allocation",
  "--quiet",
  "--version",
  "--help",
  "--help-hidden",
  "-v",
  "-h",
]);

export function resolveOptionFilteredPositionalIndex(params: {
  argv: string[];
  startIndex: number;
  optionsWithValue?: ReadonlySet<string>;
  takesValue?: (token: string, index: number) => boolean;
  options?: string[];
}): number | null {
  let afterDoubleDash = false;
  for (let i = params.startIndex; i < params.argv.length; i += 1) {
    const token = params.argv[i] ?? "";
    if (afterDoubleDash || !token) {
      return i;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-") {
      return params.options || params.takesValue ? i : null;
    }
    if (token.startsWith("-")) {
      params.options?.push(token);
      if (
        params.takesValue?.(token, i) ||
        (!token.includes("=") && params.optionsWithValue?.has(token))
      ) {
        i += 1;
      }
      continue;
    }
    return i;
  }
  return null;
}

const PYTHON_VALUE_OPTIONS = new Set(["-W", "-X", "--check-hash-based-pycs"]);

const PROFILE_VALUE_OPTIONS = new Set(["-o", "--outfile", "-s", "--sort"]);

function pythonModuleScript(argv: string[], name: string | undefined, startIndex: number) {
  if (name === "timeit" || name === "code" || name === "asyncio" || startIndex >= argv.length) {
    return null;
  }
  if (name !== "cProfile" && name !== "profile" && name !== "pdb") {
    return "unbound" as const;
  }
  const options: string[] = [];
  const index = resolveOptionFilteredPositionalIndex({
    argv,
    startIndex,
    options,
    optionsWithValue: name === "pdb" ? new Set(["-c", "--command"]) : PROFILE_VALUE_OPTIONS,
  });
  const supported =
    name === "pdb" ? /^(?:-c|--command(?:=|$))/u : /^(?:-[os]|--(?:outfile|sort)(?:=|$))/u;
  return options.every((option) => supported.test(option)) ? index : ("unbound" as const);
}

export function resolvePythonInvocation(argv: string[], pythonInspect = false) {
  let inspect = pythonInspect;
  const options: [string, number][] = [];
  const index = resolveOptionFilteredPositionalIndex({
    argv,
    startIndex: 1,
    optionsWithValue: PYTHON_VALUE_OPTIONS,
    takesValue(token, position) {
      options.push([token, position]);
      return /^-[^WmXc-]+[WX]$/u.test(token);
    },
  });
  let interactive = false;
  for (const [option, position] of options) {
    if (option === "--check-hash-based-pycs") {
      continue;
    }
    if (option === "--version" || option.startsWith("--help")) {
      return { script: null, terminal: false };
    }
    const match = /^-([bBdEhiIOPqRsStuvVx3?]*)(?:([WXcm])(.*))?$/su.exec(option);
    if (!match) {
      return { script: "unbound" as const, terminal: true };
    }
    const [, flags = "", mode, value] = match;
    if (/[hV?]/u.test(flags)) {
      return { script: null, terminal: false };
    }
    interactive ||= flags.includes("i");
    inspect &&= !/[EI]/u.test(flags);
    if (mode === "c" || mode === "m") {
      const name = value || argv[position + 1];
      return {
        script: mode === "m" ? pythonModuleScript(argv, name, position + (value ? 1 : 2)) : null,
        inline: mode === "c",
        terminal:
          interactive ||
          inspect ||
          (mode === "m" && (name === "code" || name === "asyncio" || name === "pdb")),
      };
    }
  }
  const stdin = index === null || argv[index] === "-";
  return { script: stdin ? null : index, terminal: stdin || interactive || inspect };
}

export function resolveJuliaInvocation(argv: string[]) {
  let inline: string | undefined;
  let interactive = false;
  let unbound = false;
  const index = resolveOptionFilteredPositionalIndex({
    argv,
    startIndex: 1,
    takesValue(token, position) {
      const long = token.startsWith("--");
      const switches = token.match(/^-[qi]*/u)?.[0] ?? "-";
      const option = long ? token : `-${token.slice(switches.length)}`;
      const flag = long ? (option.split("=", 1)[0] ?? option) : option.slice(0, 2);
      interactive ||= flag === "--interactive" || switches.includes("i");
      if (flag === "-" || flag === "--interactive" || JULIA_SWITCHES.has(flag)) {
        return false;
      }
      const evaluate = flag === "-e" || flag === "-E" || flag === "--eval" || flag === "--print";
      if (evaluate) {
        inline ??= flag;
      }
      const separate = option === flag;
      unbound ||=
        (!evaluate && !JULIA_VALUE_OPTIONS.has(flag)) || (separate && position + 1 >= argv.length);
      return separate;
    },
  });
  const script = inline || index === null || argv[index] === "-" ? null : index;
  return {
    script,
    unbound,
    inline,
    interactive,
  };
}

export function detectInterpreterInlineEvalArgv(
  argv: string[] | undefined | null,
): InterpreterInlineEvalHit | null {
  if (!Array.isArray(argv) || argv.length === 0) {
    return null;
  }
  const executable = argv[0]?.trim();
  if (!executable) {
    return null;
  }
  const normalized = normalizeExecutableToken(executable);
  const names = isLuaRuntime(normalized) ? ["lua"] : interpreterNameVariants(normalized);
  if (names.some((name) => PYTHON_EXECUTABLE.test(name))) {
    return resolvePythonInvocation(argv).inline
      ? createInlineEvalHit(executable, argv, "-c")
      : null;
  }
  if (names.includes("julia")) {
    const { inline } = resolveJuliaInvocation(argv);
    return inline ? createInlineEvalHit(executable, argv, inline) : null;
  }
  const spec = FLAG_INTERPRETER_INLINE_EVAL_SPECS.find((entry) =>
    names.some((name) => entry.names.includes(name)),
  );
  if (spec) {
    const script = isNodeRuntime(normalized) ? resolveRuntimeScriptPosition(argv).position : null;
    const end = typeof script === "number" ? script : argv.length;
    for (let idx = 1; idx < end; idx += 1) {
      const token = argv[idx]?.trim();
      if (!token) {
        continue;
      }
      if (token === "--") {
        if (spec.scanPastDoubleDash) {
          continue;
        }
        break;
      }
      const rawFlag = spec.rawExactFlags?.has(token)
        ? token
        : matchJoinedShortFlag(spec.rawExactFlags ?? [], token, true);
      if (rawFlag) {
        return createInlineEvalHit(executable, argv, rawFlag);
      }
      const lower = normalizeLowercaseStringOrEmpty(token);
      const flag =
        matchValueFlag(spec, token, argv[idx + 1]) ||
        matchAbbreviatedFlag(spec, lower) ||
        (spec.exactFlags.has(lower) ? lower : null) ||
        matchJoinedExactFlag(spec, token, lower) ||
        matchShortClusterFlag(spec, token) ||
        spec.prefixFlags?.find(
          ({ prefix }) => lower.startsWith(prefix) && lower.length > prefix.length,
        )?.label;
      if (flag) {
        return createInlineEvalHit(executable, argv, flag);
      }
    }
  }

  const positionalSpec = POSITIONAL_INTERPRETER_INLINE_EVAL_SPECS.find((entry) =>
    names.some((name) => entry.names.includes(name)),
  );
  if (!positionalSpec) {
    return null;
  }

  for (let idx = 1; idx < argv.length; idx += 1) {
    const token = argv[idx]?.trim();
    if (!token) {
      continue;
    }
    if (token === "--") {
      const nextToken = argv[idx + 1]?.trim();
      if (!nextToken) {
        return null;
      }
      return createInlineEvalHit(executable, argv, positionalSpec.flag);
    }
    if (positionalSpec.fileFlags?.has(token)) {
      return null;
    }
    if (
      positionalSpec.fileFlagPrefixes?.some(
        (prefix) => token.startsWith(prefix) && token.length > prefix.length,
      )
    ) {
      return null;
    }
    if (positionalSpec.exactValueFlags?.has(token)) {
      idx += 1;
      continue;
    }
    if (token.startsWith("-")) {
      continue;
    }
    return createInlineEvalHit(executable, argv, positionalSpec.flag);
  }
  return null;
}

export function describeInterpreterInlineEval(hit: InterpreterInlineEvalHit): string {
  if (hit.flag === "<command>") {
    return `${hit.normalizedExecutable} inline command`;
  }
  if (hit.normalizedExecutable === "trap" && hit.flag === "<program>") {
    return "a trap handler that could not be fully inspected";
  }
  if (hit.flag === "<program>") {
    return `${hit.normalizedExecutable} inline program`;
  }
  return `${hit.normalizedExecutable} ${hit.flag}`;
}

export function isInterpreterLikeAllowlistPattern(pattern: string | undefined | null): boolean {
  const trimmed = normalizeLowercaseStringOrEmpty(pattern);
  if (!trimmed) {
    return false;
  }
  const normalized = normalizeExecutableToken(trimmed);
  if (
    interpreterNameVariants(normalized).some((candidate) =>
      INTERPRETER_ALLOWLIST_NAMES.has(candidate),
    )
  ) {
    return true;
  }
  const basename = trimmed.replace(/\\/g, "/").split("/").pop() ?? trimmed;
  const withoutExe = basename.endsWith(".exe") ? basename.slice(0, -4) : basename;
  const strippedWildcards = withoutExe.replace(/[*?[\]{}()]/g, "").replace(/[.-]+$/, "");
  return interpreterNameVariants(strippedWildcards).some((candidate) =>
    INTERPRETER_ALLOWLIST_NAMES.has(candidate),
  );
}
