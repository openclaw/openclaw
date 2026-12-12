import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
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
    names: ["python", "python2", "python3", "pypy", "pypy3"],
    exactFlags: new Set(["-c"]),
    shortClusterFlags: [
      {
        label: "-c",
        flag: "c",
        prefixChars: "BEIOPRSbdiqsuvx",
      },
    ],
  },
  {
    names: ["node", "nodejs", "bun", "deno"],
    exactFlags: new Set(["-e", "--eval", "-p", "--print"]),
  },
  {
    names: ["awk", "gawk", "mawk", "nawk"],
    exactFlags: new Set(["-e", "--source"]),
    // gawk before 4.0 accepted "--s" for "--source"; modern releases reject it
    // as ambiguous with "--sandbox", so the older executable case sets the floor.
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
    names: ["julia"],
    exactFlags: new Set(["-e", "--eval", "--print"]),
    rawExactFlags: new Set(["-E"]),
  },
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
    names: ["gdb"],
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
    // GNU make keeps "--e" ambiguous with "--environment-overrides";
    // "--ev" is the shortest unique spelling of "--eval".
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
  ),
);

function interpreterNameVariants(value: string): readonly string[] {
  const stripped = value.replace(VERSION_SUFFIX_PATTERN, "");
  // Do not synthesize one-letter interpreter names: commands like r2 can use
  // their own eval flags and must not be mistaken for R inline execution.
  return stripped === value || stripped.length < 2 ? [value] : [value, stripped];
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
    /^core\.(?:pager|sshcommand|editor|fsmonitor|hookspath|askpass|gitproxy)$/.test(key) ||
    key === "sequence.editor" ||
    key === "diff.external" ||
    key === "gpg.program" ||
    ((key === "credential.helper" || (key.startsWith("alias.") && key.length > 6)) &&
      (fromEnv || value[separator + 1] === "!"))
  );
}

const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--config-env",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--attr-source",
]);

function matchGitSubcommand(argv: readonly string[]): string | null {
  let command: string | undefined;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      break;
    }
    if (!token) {
      continue;
    }
    if (!command) {
      if (GIT_GLOBAL_VALUE_OPTIONS.has(token)) {
        index += 1;
      } else if (!token.startsWith("-")) {
        command = token;
      }
      continue;
    }
    if (command === "submodule" || command === "bisect") {
      if (token.startsWith("-")) {
        continue;
      }
      return token === (command === "submodule" ? "foreach" : "run") ? "<command>" : null;
    }
    if (command === "clone" && token.startsWith("-u")) {
      return "-u";
    }
    if ((command === "rebase" || command === "difftool") && token.startsWith("-x")) {
      return "-x";
    }
    if (command === "difftool" && (token === "--extcmd" || token.startsWith("--extcmd="))) {
      return "--extcmd";
    }
    if (
      command === "filter-branch" &&
      /^--(?:env|tree|index|parent|msg|commit|tag-name)-filter$/.test(token)
    ) {
      return token;
    }
  }
  return null;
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
  const names = interpreterNameVariants(normalizeExecutableToken(executable));
  const spec = FLAG_INTERPRETER_INLINE_EVAL_SPECS.find((entry) =>
    names.some((name) => entry.names.includes(name)),
  );
  if (spec) {
    for (let idx = 1; idx < argv.length; idx += 1) {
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

  if (names.includes("git")) {
    const flag = matchGitSubcommand(argv);
    return flag ? createInlineEvalHit(executable, argv, flag) : null;
  }

  const positionalSpec = POSITIONAL_INTERPRETER_INLINE_EVAL_SPECS.find((entry) =>
    names.some((name) => entry.names.includes(name)),
  );
  if (!positionalSpec) {
    return null;
  }

  // These tools can execute user-provided programs once the first non-option token is reached.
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
