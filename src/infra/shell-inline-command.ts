import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";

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
const POWERSHELL_STARTUP_SWITCHES = new Set([
  ...expandPowerShellSwitchPrefixForms("nologo", "nol"),
  ...expandPowerShellSwitchPrefixForms("noninteractive", "noni"),
]);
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

export function createShellOptionScanner(argv: readonly string[], posix = true) {
  const shell = normalizeExecutableToken(argv[0] ?? "");
  let shOptionLetters = false;
  let prefixEnd = 1;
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
  return (index: number, raw = argv[index] ?? "") => {
    if (!posix) {
      return { token: raw, terminator: raw === "--" };
    }
    const token =
      index < prefixEnd && raw.startsWith("-") && !raw.startsWith("--") ? `-${raw}` : raw;
    const terminator =
      token === "--" ||
      token === "-" ||
      (token === "+" && (shell === "zsh" || shell === "ksh" || shell === "mksh")) ||
      (shell === "zsh" &&
        (/^[+-][^-o]*-$/u.test(token) || (!shOptionLetters && /^[+-][^-o]*b/u.test(token))));
    let enabledOption: string | undefined;
    if (shell === "zsh" && !terminator) {
      const named = /^(?:[+-]-|[+-][^-o]*o)(.*)$/u.exec(token);
      if (named) {
        const name = (named[1] || argv[index + 1] || "").toLowerCase().replaceAll(/[_-]/gu, "");
        const negated = name.startsWith("no");
        const option = negated ? name.slice(2) : name;
        const enabled = token.startsWith("-") !== negated;
        enabledOption = enabled ? option : undefined;
        if (option === "shoptionletters") {
          shOptionLetters = enabled;
        }
      }
    }
    return { token, terminator, enabledOption };
  };
}

const POSIX_SHELLS_WITH_ATTACHED_OPTION_VALUES = new Set(["ksh", "mksh", "yash", "zsh"]);
const POSIX_SHELLS_WITH_PLUS_COMMAND = new Set(["bash", "dash", "sh", "zsh"]);

function countSeparateValueOptionChars(
  token: string,
  shell: string,
  visit?: (flag: string, offset: number, attached?: string) => void,
): number {
  const attachedValues = POSIX_SHELLS_WITH_ATTACHED_OPTION_VALUES.has(shell);
  let count = 0;
  for (let index = 1; index < token.length; index += 1) {
    const char = token.charAt(index);
    if (char === "o" && attachedValues && index + 1 < token.length) {
      visit?.(char, count, token.slice(index + 1));
      break;
    }
    visit?.(char, count);
    if (char === "o" || (char === "O" && !attachedValues)) {
      count += 1;
    }
  }
  return count;
}

function parseCombinedCommandFlag(
  token: string,
  shell: string,
): { attachedCommand: string | null; separateValueCount: number } | null {
  const plusCommand = token[0] === "+" && POSIX_SHELLS_WITH_PLUS_COMMAND.has(shell);
  if (token.length < 2 || (token[0] !== "-" && !plusCommand) || token[1] === "-") {
    return null;
  }
  const optionChars = token.slice(1);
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
  const scan = createShellOptionScanner(argv, options.allowCombinedC === true);
  const scanAfterC = options.allowCombinedC && POSIX_SHELLS_WITH_PLUS_COMMAND.has(shell);
  for (let i = 1; i < argv.length;) {
    const { token, terminator } = scan(i, options.allowCombinedC ? argv[i] : argv[i]?.trim());
    if (options.allowCombinedC && (!token || (token === "+" && !scanAfterC))) {
      break;
    }
    if (!token) {
      i += 1;
      continue;
    }
    const lower = normalizeLowercaseStringOrEmpty(token);
    const comparableToken = options.allowCombinedC ? token : lower;
    const exact = flags.has(comparableToken);
    const combined =
      !exact && options.allowCombinedC ? parseCombinedCommandFlag(token, shell) : null;
    if (exact || combined) {
      if (combined && combined.attachedCommand !== null) {
        return { command: combined.attachedCommand.trim() || null, valueTokenIndex: i };
      }
      let commandIndex = i + 1 + (combined?.separateValueCount ?? 0);
      if (scanAfterC) {
        while (commandIndex < argv.length) {
          const next = scan(commandIndex);
          if (!next.token.startsWith("-") && !next.token.startsWith("+")) {
            break;
          }
          commandIndex += advancePosixInlineOptionScan(next.token, shell);
          if (next.terminator) {
            break;
          }
        }
      }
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
    if (terminator) {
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

export function resolvePowerShellFileOperand(argv: string[]) {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  if (executable !== "pwsh" && executable !== "powershell") {
    return undefined;
  }
  for (let i = 1; i < argv.length;) {
    const arg = argv[i] ?? "";
    const flag = normalizeLowercaseStringOrEmpty(arg);
    const explicit = POWERSHELL_INLINE_FILE_FLAGS.has(flag);
    if (explicit || !isPowerShellOptionToken(arg) || flag.endsWith(".ps1")) {
      const index = explicit ? i + 1 : i;
      const token = argv[index];
      return token && token !== "-"
        ? {
            index,
            token: token.replaceAll("\\", "/"),
            noProfile: !hasPowerShellProfileStartupBeforeInlineCommand(argv, i + 1),
          }
        : undefined;
    }
    if (POWERSHELL_OPTIONS_WITH_SEPARATE_VALUES.has(flag)) {
      i += 2;
    } else if (
      POWERSHELL_NO_PROFILE_FLAGS.has(flag) ||
      POWERSHELL_STARTUP_SWITCHES.has(flag) ||
      POWERSHELL_UNREVIEWED_STARTUP_FLAGS.has(flag)
    ) {
      i += 1;
    } else {
      return undefined;
    }
  }
  return undefined;
}

export function hasPowerShellProfileStartupBeforeInlineCommand(
  argv: string[],
  valueTokenIndex: number | null = resolvePowerShellInlineCommandMatch(argv).valueTokenIndex,
): boolean {
  let profilesDisabled = false;
  const commandFlagIndex = valueTokenIndex === null ? argv.length : valueTokenIndex - 1;
  for (let index = 1; index < commandFlagIndex;) {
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

  return valueTokenIndex === null || !profilesDisabled;
}

export function isPowerShellInlineRestCommandFlag(token: string): boolean {
  return POWERSHELL_INLINE_REST_COMMAND_FLAGS.has(normalizeLowercaseStringOrEmpty(token));
}

export function isPowerShellInlineFileCommandFlag(token: string): boolean {
  return POWERSHELL_INLINE_FILE_FLAGS.has(normalizeLowercaseStringOrEmpty(token));
}

export function isPowerShellInlineEncodedCommandFlag(token: string): boolean {
  return POWERSHELL_INLINE_ENCODED_COMMAND_FLAGS.has(normalizeLowercaseStringOrEmpty(token));
}

export function resolvePosixShellOptions(
  argv: readonly string[],
  initial?: { autoExport: boolean; errexit: boolean; nounset: boolean },
) {
  const shell = normalizeExecutableToken(argv[0] ?? "");
  const scan = createShellOptionScanner(argv);
  let autoExport = initial?.autoExport ?? false;
  let errexit = initial?.errexit ?? false;
  let nounset = initial?.nounset ?? false;
  const apply = (flag: string, enabled: boolean, name?: string) => {
    const option = shell === "zsh" ? name?.replaceAll("_", "").toLowerCase() : name;
    if (flag === "a" || option === "allexport") {
      autoExport = enabled;
    } else if (flag === "e" || option === "errexit") {
      errexit = enabled;
    } else if (flag === "u" || option === "nounset") {
      nounset = enabled;
    }
  };
  for (let i = 1; i < argv.length;) {
    const { token, terminator } = scan(i);
    if (terminator || !/^[+-]/u.test(token)) {
      break;
    }
    let advance;
    if (token.startsWith("--")) {
      apply("o", true, token.slice(2));
      advance = advancePosixInlineOptionScan(token, shell);
    } else {
      advance =
        1 +
        countSeparateValueOptionChars(token, shell, (flag, offset, attached) => {
          apply(
            flag,
            token[0] === "-",
            flag === "o" ? (attached ?? argv[i + 1 + offset]) : undefined,
          );
        });
    }
    if (POSIX_INLINE_COMMAND_FLAGS.has(token) || parseCombinedCommandFlag(token, shell)) {
      break;
    }
    i += advance;
  }
  return { autoExport, errexit, nounset };
}

export function hasPosixInteractiveStartupBeforeInlineCommand(
  argv: readonly string[],
  flags: ReadonlySet<string>,
): boolean {
  return hasPosixStartupMode(argv, flags, "--interactive", "i");
}

export function hasPosixLoginStartupBeforeInlineCommand(
  argv: readonly string[],
  flags: ReadonlySet<string>,
): boolean {
  return hasPosixStartupMode(argv, flags, "--login", "l");
}

export function hasPosixLoginStartupBeforeScript(argv: readonly string[]): boolean {
  return hasPosixStartupMode(argv, null, "--login", "l");
}

function hasPosixStartupMode(
  argv: readonly string[],
  flags: ReadonlySet<string> | null,
  longOption: string,
  shortOption: string,
): boolean {
  const shell = normalizeExecutableToken(argv[0] ?? "");
  const scan = createShellOptionScanner(argv);
  let sawStartupMode = false;
  for (let i = 1; i < argv.length;) {
    const { token, terminator, enabledOption } = scan(i);
    if (!token.startsWith("-") && !token.startsWith("+")) {
      return sawStartupMode;
    }
    if (flags === null && token === "--noprofile" && shell === "bash") {
      return false;
    }
    const short = token.startsWith("-") && !token.startsWith("--") ? token.slice(1) : "";
    const named = POSIX_SHELLS_WITH_ATTACHED_OPTION_VALUES.has(shell) ? short.indexOf("o") : -1;
    const switches = named < 0 ? short : short.slice(0, named);
    if (
      token === longOption ||
      switches.includes(shortOption) ||
      enabledOption === longOption.slice(2)
    ) {
      sawStartupMode = true;
    }
    if (
      terminator ||
      ((sawStartupMode || !POSIX_SHELLS_WITH_PLUS_COMMAND.has(shell)) &&
        (flags?.has(token) || parseCombinedCommandFlag(token, shell) !== null))
    ) {
      return sawStartupMode;
    }
    i += advancePosixInlineOptionScan(token, shell);
  }
  return false;
}

function hasFishOption(argv: string[], matches: (token: string) => boolean): boolean {
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]?.trim();
    if (!token) {
      continue;
    }
    if (token === "--") {
      return false;
    }
    if (matches(token)) {
      return true;
    }
    if (!token.startsWith("-") && !token.startsWith("+")) {
      return false;
    }
  }
  return false;
}

export function hasFishInitCommandOption(argv: string[]): boolean {
  return hasFishOption(
    argv,
    (token) =>
      token.startsWith("-C") || token === "--init-command" || token.startsWith("--init-command="),
  );
}

export function hasFishAttachedCommandOption(argv: string[]): boolean {
  return hasFishOption(argv, (token) => token.startsWith("-c") && token !== "-c");
}
