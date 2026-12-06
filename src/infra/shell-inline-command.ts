import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";

// Shell inline-command parsing recognizes POSIX, cmd, and PowerShell command
// flags so approval surfaces can distinguish wrapper argv from executed text.
export const POSIX_INLINE_COMMAND_FLAGS = new Set([
  "-lc",
  "-c",
  "--command",
  "--commands",
  "--cmdline",
]);
export const NUSHELL_INLINE_COMMAND_FLAGS = new Set([
  ...POSIX_INLINE_COMMAND_FLAGS,
  "-e",
  "--execute",
]);

function expandPowerShellSwitchPrefixForms(match: string, smallestMatch: string): string[] {
  const forms: string[] = [];
  for (let length = smallestMatch.length; length <= match.length; length += 1) {
    const prefix = match.slice(0, length);
    forms.push(`-${prefix}`, `--${prefix}`, `/${prefix}`);
  }
  return forms;
}

function expandPowerShellSwitchForms(names: readonly string[]): string[] {
  return names.flatMap((name) => {
    const normalized = normalizeLowercaseStringOrEmpty(name);
    return [`-${normalized}`, `--${normalized}`, `/${normalized}`];
  });
}

const POWERSHELL_COMMAND_FLAGS = [
  ...expandPowerShellSwitchPrefixForms("command", "c"),
  ...expandPowerShellSwitchPrefixForms("commandwithargs", "cwa"),
  ...expandPowerShellSwitchForms(["cwa"]),
];
const POWERSHELL_FILE_FLAGS = expandPowerShellSwitchPrefixForms("file", "f");
const POWERSHELL_INLINE_FILE_FLAGS = new Set(POWERSHELL_FILE_FLAGS);
const POWERSHELL_NO_PROFILE_FLAGS = new Set(expandPowerShellSwitchPrefixForms("noprofile", "nop"));
const POWERSHELL_UNREVIEWED_STARTUP_FLAGS = new Set([
  ...expandPowerShellSwitchPrefixForms("configurationfile", "conf"),
  ...expandPowerShellSwitchPrefixForms("configurationname", "config"),
  ...expandPowerShellSwitchPrefixForms("custompipename", "cus"),
  ...expandPowerShellSwitchPrefixForms("encodedarguments", "encodeda"),
  ...expandPowerShellSwitchForms(["ea"]),
  ...expandPowerShellSwitchPrefixForms("interactive", "i"),
  ...expandPowerShellSwitchPrefixForms("login", "l"),
  ...expandPowerShellSwitchPrefixForms("namedpipeservermode", "nam"),
  ...expandPowerShellSwitchPrefixForms("noexit", "noe"),
  ...expandPowerShellSwitchPrefixForms("psconsolefile", "pscf"),
  ...expandPowerShellSwitchForms(["pscf"]),
  ...expandPowerShellSwitchPrefixForms("servermode", "s"),
  ...expandPowerShellSwitchPrefixForms("settingsfile", "settings"),
  ...expandPowerShellSwitchPrefixForms("socketservermode", "so"),
  ...expandPowerShellSwitchPrefixForms("sshservermode", "ssh"),
  ...expandPowerShellSwitchPrefixForms("v2socketservermode", "v2so"),
]);
const POWERSHELL_INLINE_ENCODED_COMMAND_FLAGS = new Set([
  ...expandPowerShellSwitchPrefixForms("encodedcommand", "e"),
  ...expandPowerShellSwitchPrefixForms("ec", "e"),
]);

const POWERSHELL_INLINE_COMMAND_FLAGS = new Set([
  ...POWERSHELL_COMMAND_FLAGS,
  ...POWERSHELL_FILE_FLAGS,
  ...POWERSHELL_INLINE_ENCODED_COMMAND_FLAGS,
]);

const POWERSHELL_INLINE_REST_COMMAND_FLAGS = new Set(POWERSHELL_COMMAND_FLAGS);

const POWERSHELL_OPTIONS_WITH_SEPARATE_VALUES = new Set([
  ...expandPowerShellSwitchPrefixForms("configurationfile", "conf"),
  ...expandPowerShellSwitchPrefixForms("configurationname", "config"),
  ...expandPowerShellSwitchPrefixForms("custompipename", "cus"),
  ...expandPowerShellSwitchPrefixForms("encodedarguments", "encodeda"),
  ...expandPowerShellSwitchPrefixForms("executionpolicy", "ex"),
  ...expandPowerShellSwitchPrefixForms("inputformat", "inp"),
  ...expandPowerShellSwitchPrefixForms("outputformat", "o"),
  ...expandPowerShellSwitchPrefixForms("psconsolefile", "pscf"),
  ...expandPowerShellSwitchPrefixForms("settingsfile", "settings"),
  ...expandPowerShellSwitchPrefixForms("token", "to"),
  ...expandPowerShellSwitchPrefixForms("utctimestamp", "utc"),
  ...expandPowerShellSwitchPrefixForms("version", "v"),
  ...expandPowerShellSwitchPrefixForms("windowstyle", "w"),
  ...expandPowerShellSwitchPrefixForms("workingdirectory", "w"),
  ...expandPowerShellSwitchForms(["ea", "ep", "if", "of", "pscf", "wd"]),
]);

const POSIX_SHELL_OPTIONS_WITH_SEPARATE_VALUES = new Set(["--init-file", "--rcfile"]);

// Bash recognizes these words with one or two dashes, but only before its
// first short option. In particular, a later -rcfile is a short-option cluster.
const BASH_LONG_OPTIONS = new Set([
  "debug",
  "debugger",
  "dump-po-strings",
  "dump-strings",
  "help",
  "init-file",
  "login",
  "noediting",
  "noprofile",
  "norc",
  "posix",
  "pretty-print",
  "protected",
  "rcfile",
  "restricted",
  "verbose",
  "version",
  "wordexp",
]);

/** Preserve Bash's leading long-option phase when walking shell argv. */
export function createPosixShellOptionNormalizer(
  argv: readonly string[],
): (token: string, index: number) => string {
  const shell = normalizeExecutableToken(argv[0] ?? "");
  let prefixEnd = 1;
  // `sh` may be Bash; other sh implementations reject these long words.
  if (shell === "bash" || shell === "sh") {
    while (prefixEnd < argv.length) {
      const token = argv[prefixEnd] ?? "";
      const name = token.startsWith("--")
        ? token.slice(2)
        : token.startsWith("-")
          ? token.slice(1)
          : "";
      if (!BASH_LONG_OPTIONS.has(name)) {
        break;
      }
      prefixEnd += name === "init-file" || name === "rcfile" ? 2 : 1;
    }
  }
  return (token, index) =>
    index < prefixEnd && token.startsWith("-") && !token.startsWith("--") ? `-${token}` : token;
}

// zsh, ksh, mksh, and yash bind a -o/+o option name to the rest of the option word
// (-obadpattern); only a trailing bare o (-o, -xo) reads the next argv token.
const POSIX_SHELLS_WITH_ATTACHED_OPTION_VALUES = new Set(["ksh", "mksh", "yash", "zsh"]);

function countSeparateValueOptionChars(token: string, shell: string): number {
  const attachedValues = POSIX_SHELLS_WITH_ATTACHED_OPTION_VALUES.has(shell);
  let count = 0;
  for (let index = 1; index < token.length; index += 1) {
    const char = token[index];
    if (char === "o") {
      if (attachedValues) {
        // The remainder of the word is the option name; no further letters are flags.
        return index === token.length - 1 ? count + 1 : count;
      }
      count += 1;
      continue;
    }
    // zsh -O/+O toggle CORRECT_ALL and take no value; bash -O/+O read a shopt name.
    // ksh, mksh, and yash reject -O before running a script, so it never reads a value.
    if (char === "O" && !attachedValues) {
      count += 1;
    }
  }
  return count;
}

function parseCombinedCommandFlag(
  token: string,
  shell: string,
): { attachedCommand: string | null; separateValueCount: number } | null {
  if (token.length < 2 || token[0] !== "-" || token[1] === "-") {
    return null;
  }
  const optionChars = token.slice(1);
  // For shells with attached option names, everything after an o is the name (-oxtrace),
  // not further flags, so a c inside it is not the command flag.
  const attachedNameIndex = POSIX_SHELLS_WITH_ATTACHED_OPTION_VALUES.has(shell)
    ? optionChars.indexOf("o")
    : -1;
  const commandFlagIndex =
    attachedNameIndex === -1
      ? optionChars.indexOf("c")
      : optionChars.slice(0, attachedNameIndex + 1).indexOf("c");
  if (commandFlagIndex === -1 || optionChars.includes("-")) {
    return null;
  }
  const suffix = optionChars.slice(commandFlagIndex + 1);
  if (suffix && !/^[A-Za-z]+$/.test(suffix)) {
    return { attachedCommand: suffix, separateValueCount: 0 };
  }
  return {
    attachedCommand: null,
    separateValueCount: countSeparateValueOptionChars(token, shell),
  };
}

function combinedSeparateValueOptionCount(token: string, shell: string): number {
  if (
    token.length < 2 ||
    (token[0] !== "-" && token[0] !== "+") ||
    token[1] === "-" ||
    token.slice(1).includes("-")
  ) {
    return 0;
  }
  return countSeparateValueOptionChars(token, shell);
}

function isPosixShortOption(token: string, option: string): boolean {
  return token.startsWith("-") && !token.includes("-", 1) && token.includes(option, 1);
}

/** Return how many argv tokens a POSIX shell option consumes while scanning. */
export function advancePosixInlineOptionScan(token: string, shell: string): number {
  const combinedValueCount = combinedSeparateValueOptionCount(token, shell);
  if (combinedValueCount > 0) {
    return 1 + combinedValueCount;
  }
  if (POSIX_SHELL_OPTIONS_WITH_SEPARATE_VALUES.has(token)) {
    return 2;
  }
  return 1;
}

function isPowerShellOptionToken(token: string): boolean {
  return token.startsWith("-") || /^\/[A-Za-z][A-Za-z0-9]*$/.test(token);
}

/** Find the inline command payload for a shell wrapper argv. */
export function resolveInlineCommandMatch(
  argv: readonly string[],
  flags: ReadonlySet<string>,
  options: {
    allowCombinedC?: boolean;
    isOptionToken?: (token: string) => boolean;
    restValueFlags?: ReadonlySet<string>;
    stopAtFirstNonOption?: boolean;
    valueOptions?: ReadonlySet<string>;
  } = {},
): { command: string | null; valueTokenIndex: number | null } {
  const shell = normalizeExecutableToken(argv[0] ?? "");
  const normalizeOption = createPosixShellOptionNormalizer(argv);
  for (let i = 1; i < argv.length; ) {
    const rawToken = options.allowCombinedC ? argv[i] : argv[i]?.trim();
    const token = rawToken && options.allowCombinedC ? normalizeOption(rawToken, i) : rawToken;
    if (
      options.allowCombinedC &&
      (!token || token === "-" || token === "+" || (shell === "zsh" && token === "+-"))
    ) {
      break;
    }
    if (!token) {
      i += 1;
      continue;
    }
    const lower = normalizeLowercaseStringOrEmpty(token);
    if (lower === "--") {
      break;
    }
    const comparableToken = options.allowCombinedC ? token : lower;
    const exact = flags.has(comparableToken);
    const combined =
      !exact && options.allowCombinedC ? parseCombinedCommandFlag(token, shell) : null;
    if (exact || combined) {
      if (combined && combined.attachedCommand !== null) {
        return { command: combined.attachedCommand.trim() || null, valueTokenIndex: i };
      }
      const commandIndex = i + 1 + (combined?.separateValueCount ?? 0);
      const valueTokenIndex = !combined && commandIndex >= argv.length ? null : commandIndex;
      const command =
        exact && options.restValueFlags?.has(comparableToken)
          ? argv
              .slice(i + 1)
              .map((arg) => arg.trim())
              .join(" ")
              .trim()
          : argv[commandIndex]?.trim();
      return { command: command ? command : null, valueTokenIndex };
    }
    // zsh -b/+b ends options after this word; an attached -o name is not flags.
    if (options.allowCombinedC && shell === "zsh" && /^[+-][^-o]*b/u.test(token)) {
      break;
    }
    if (options.valueOptions?.has(lower)) {
      i += 2;
      continue;
    }
    const isOptionToken =
      options.isOptionToken?.(token) ?? (token.startsWith("-") || token.startsWith("+"));
    if (options.stopAtFirstNonOption && !isOptionToken) {
      break;
    }
    if (options.allowCombinedC && !token.startsWith("-") && !token.startsWith("+")) {
      break;
    }
    i += options.allowCombinedC ? advancePosixInlineOptionScan(token, shell) : 1;
  }
  return { command: null, valueTokenIndex: null };
}

/** Return true when an inline shell payload directly dispatches positional args. */
export function isDirectShellPositionalCarrierCommand(command: string): boolean {
  const trimmed = command.trim();
  const shellWhitespace = String.raw`[^\S\r\n]+`;
  const positionalZero = String.raw`(?:\$(?:0|\{0\})|"\$(?:0|\{0\})")`;
  const positionalArg = String.raw`(?:\$(?:[@*]|[1-9]|\{[@*1-9]\})|"\$(?:[@*]|[1-9]|\{[@*1-9]\})")`;
  return new RegExp(
    `^(?:exec${shellWhitespace}(?:--${shellWhitespace})?)?${positionalZero}(?:${shellWhitespace}${positionalArg})*$`,
    "u",
  ).test(trimmed);
}

/** Find the PowerShell inline command payload and value token index. */
export function resolvePowerShellInlineCommandMatch(argv: string[]): {
  command: string | null;
  valueTokenIndex: number | null;
} {
  return resolveInlineCommandMatch(argv, POWERSHELL_INLINE_COMMAND_FLAGS, {
    isOptionToken: isPowerShellOptionToken,
    restValueFlags: POWERSHELL_INLINE_REST_COMMAND_FLAGS,
    stopAtFirstNonOption: true,
    valueOptions: POWERSHELL_OPTIONS_WITH_SEPARATE_VALUES,
  });
}

/** Detect default PowerShell profiles or OS login startup before a command. */
export function hasPowerShellProfileStartupBeforeInlineCommand(
  argv: string[],
  valueTokenIndex: number | null = resolvePowerShellInlineCommandMatch(argv).valueTokenIndex,
): boolean {
  let profilesDisabled = false;
  // Positional scripts and bare sessions have no reviewable inline payload;
  // never bind mutable script contents or future stdin to a command approval.
  const commandFlagIndex = valueTokenIndex === null ? argv.length : valueTokenIndex - 1;
  for (let index = 1; index < commandFlagIndex; ) {
    const rawToken = argv[index] ?? "";
    if (rawToken === "--") {
      return true;
    }
    if (rawToken === "-") {
      return true;
    }
    if (!isPowerShellOptionToken(rawToken)) {
      return true;
    }
    const token = normalizeLowercaseStringOrEmpty(rawToken);
    if (POWERSHELL_UNREVIEWED_STARTUP_FLAGS.has(token)) {
      return true;
    }
    if (POWERSHELL_NO_PROFILE_FLAGS.has(token)) {
      profilesDisabled = true;
    }
    index += POWERSHELL_OPTIONS_WITH_SEPARATE_VALUES.has(token) ? 2 : 1;
  }

  // A switch-only PowerShell invocation remains an interactive stdin reader.
  return valueTokenIndex === null || !profilesDisabled;
}

/** Return true when a PowerShell flag consumes the rest of argv as command text. */
export function isPowerShellInlineRestCommandFlag(token: string): boolean {
  return POWERSHELL_INLINE_REST_COMMAND_FLAGS.has(normalizeLowercaseStringOrEmpty(token));
}

/** Return true when a PowerShell flag treats the next token as script file text. */
export function isPowerShellInlineFileCommandFlag(token: string): boolean {
  return POWERSHELL_INLINE_FILE_FLAGS.has(normalizeLowercaseStringOrEmpty(token));
}

/** Return true when a PowerShell flag executes an opaque encoded command. */
export function isPowerShellInlineEncodedCommandFlag(token: string): boolean {
  return POWERSHELL_INLINE_ENCODED_COMMAND_FLAGS.has(normalizeLowercaseStringOrEmpty(token));
}

export function hasPosixInteractiveStartupBeforeInlineCommand(
  argv: readonly string[],
  flags: ReadonlySet<string>,
): boolean {
  return hasPosixStartupModeBeforeInlineCommand(argv, flags, "--interactive", "i");
}

export function hasPosixLoginStartupBeforeInlineCommand(
  argv: readonly string[],
  flags: ReadonlySet<string>,
): boolean {
  return hasPosixStartupModeBeforeInlineCommand(argv, flags, "--login", "l");
}

function hasPosixStartupModeBeforeInlineCommand(
  argv: readonly string[],
  flags: ReadonlySet<string>,
  longOption: string,
  shortOption: string,
): boolean {
  const shell = normalizeExecutableToken(argv[0] ?? "");
  const normalizeOption = createPosixShellOptionNormalizer(argv);
  let sawStartupMode = false;
  for (let i = 1; i < argv.length; ) {
    const token = normalizeOption(argv[i]?.trim() ?? "", i);
    if (!token) {
      i += 1;
      continue;
    }
    if (token === "--") {
      return false;
    }
    if (token === longOption || isPosixShortOption(token, shortOption)) {
      sawStartupMode = true;
    }
    if (flags.has(token) || parseCombinedCommandFlag(token, shell) !== null) {
      return sawStartupMode;
    }
    if (!token.startsWith("-") && !token.startsWith("+")) {
      return false;
    }
    i += advancePosixInlineOptionScan(token, shell);
  }
  return false;
}

const FISH_LONG_OPTIONS_WITH_SEPARATE_VALUE = new Set([
  "--command",
  "--init-command",
  "--debug",
  "--debug-output",
  "--profile",
  "--profile-startup",
  "--features",
]);
const FISH_SHORT_VALUE_OPTIONS = new Set(["c", "C", "d", "o", "p", "f"]);

function scanFishOptions(argv: readonly string[]): {
  hasInitCommand: boolean;
  hasAttachedCommand: boolean;
  commandCount: number;
} {
  let hasInitCommand = false;
  let hasAttachedCommand = false;
  let commandCount = 0;

  for (let i = 1; i < argv.length; ) {
    const token = argv[i]?.trim();
    if (!token) {
      i += 1;
      continue;
    }
    if (token === "--") {
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      break;
    }
    if (token.startsWith("--")) {
      if (token === "--init-command" || token.startsWith("--init-command=")) {
        hasInitCommand = true;
      } else if (token === "--command" || token.startsWith("--command=")) {
        commandCount += 1;
      }
      i += FISH_LONG_OPTIONS_WITH_SEPARATE_VALUE.has(token) ? 2 : 1;
      continue;
    }
    let consumesNext = false;
    for (let j = 1; j < token.length; j += 1) {
      const ch = token[j];
      if (!ch || !FISH_SHORT_VALUE_OPTIONS.has(ch)) {
        continue;
      }
      const hasAttachedValue = j < token.length - 1;
      if (ch === "C") {
        hasInitCommand = true;
      } else if (ch === "c") {
        commandCount += 1;
        if (hasAttachedValue) {
          hasAttachedCommand = true;
        }
      }
      consumesNext = !hasAttachedValue;
      break;
    }
    i += consumesNext ? 2 : 1;
  }

  return { hasInitCommand, hasAttachedCommand, commandCount };
}

/** Detect fish init-command options that run before the inline command. */
export function hasFishInitCommandOption(argv: string[]): boolean {
  return scanFishOptions(argv).hasInitCommand;
}

/** Detect fish attached `-cCOMMAND` forms that should not be rebound. */
export function hasFishAttachedCommandOption(argv: string[]): boolean {
  return scanFishOptions(argv).hasAttachedCommand;
}

/** Detect fish invocations carrying multiple `-c`/`--command` payloads. */
export function hasFishMultipleCommandOptions(argv: string[]): boolean {
  return scanFishOptions(argv).commandCount > 1;
}
