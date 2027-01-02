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

function powerShellPrefixes(name: string, shortest: string): string[] {
  const forms = [];
  for (let length = shortest.length; length <= name.length; length += 1) {
    forms.push(name.slice(0, length));
  }
  return forms;
}

const POWERSHELL_COMMAND = new Set([
  ...powerShellPrefixes("command", "c"),
  "commandwithargs",
  "cwa",
]);
const POWERSHELL_FILE = new Set(powerShellPrefixes("file", "f"));
const POWERSHELL_ENCODED = new Set([...powerShellPrefixes("encodedcommand", "e"), "ec"]);
const POWERSHELL_NO_PROFILE = new Set(powerShellPrefixes("noprofile", "nop"));
const POWERSHELL_SWITCHES = new Set([
  ...powerShellPrefixes("nologo", "nol"),
  ...powerShellPrefixes("noninteractive", "noni"),
]);
const POWERSHELL_OPTIONS = new Set([
  ...powerShellPrefixes("executionpolicy", "ex"),
  "ep",
  ...powerShellPrefixes("inputformat", "inp"),
  "if",
  ...powerShellPrefixes("outputformat", "o"),
  "of",
  ...powerShellPrefixes("windowstyle", "w"),
]);
const POWERSHELL_DIRECTORY = new Set([...powerShellPrefixes("workingdirectory", "wo"), "wd"]);
const POWERSHELL_STARTUP_FILES = new Set([
  "configurationfile",
  ...powerShellPrefixes("settingsfile", "settings"),
]);
const POWERSHELL_STARTUP_OPTIONS = new Set([
  ...powerShellPrefixes("configurationname", "config"),
  ...powerShellPrefixes("custompipename", "cus"),
  ...powerShellPrefixes("encodedarguments", "encodeda"),
  "ea",
]);
const POWERSHELL_STARTUP_SWITCHES = new Set([
  ...powerShellPrefixes("interactive", "i"),
  ...powerShellPrefixes("login", "l"),
  ...powerShellPrefixes("namedpipeservermode", "nam"),
  ...powerShellPrefixes("noexit", "noe"),
  ...powerShellPrefixes("servermode", "s"),
  ...powerShellPrefixes("socketservermode", "so"),
  ...powerShellPrefixes("sshservermode", "sshs"),
]);
const POWERSHELL_WINDOWS_OPTIONS = new Set([
  ...powerShellPrefixes("token", "to"),
  ...powerShellPrefixes("utctimestamp", "utc"),
]);
const POWERSHELL_WINDOWS_SERVER = new Set(powerShellPrefixes("v2socketservermode", "v2so"));
const POWERSHELL_LEGACY_VERSION = new Set(powerShellPrefixes("version", "v"));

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

function isShellBoundaryWhitespace(charCode: number): boolean {
  return charCode === 0x20 || charCode === 0x09 || charCode === 0x0a;
}

export function trimShellBoundaryWhitespace(command: string): string {
  let start = 0;
  let end = command.length;
  while (start < end && isShellBoundaryWhitespace(command.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isShellBoundaryWhitespace(command.charCodeAt(end - 1))) {
    end -= 1;
  }
  return command.slice(start, end);
}

function inlineCommandValue(value: string | undefined): string | null {
  return value && trimShellBoundaryWhitespace(value) ? value : null;
}

export function resolveInlineCommandMatch(
  argv: readonly string[],
  flags: ReadonlySet<string>,
  options: {
    allowCombinedC?: boolean;
    isOptionToken?: (token: string) => boolean;
    stopAtFirstNonOption?: boolean;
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
        return { command: inlineCommandValue(combined.attachedCommand), valueTokenIndex: i };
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
      return { command: inlineCommandValue(argv[commandIndex]), valueTokenIndex };
    }
    if (terminator) {
      break;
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

const MAX_POSITIONAL_ARGV_BYTES = 8 * 1024 * 1024;
const shellWhitespace = String.raw`[ \t]+`;
const positionalZero = String.raw`(?:\$(?:0|\{0\})|"\$(?:0|\{0\})")`;
const positionalArg = String.raw`(?:\$(?:[@*]|[1-9]|\{[@*1-9]\})|"\$(?:[@*]|[1-9]|\{[@*1-9]\})")`;
const positionalCarrier = new RegExp(
  `^(?:exec${shellWhitespace}(?:--${shellWhitespace})?)?(${positionalZero})((?:${shellWhitespace}${positionalArg})*)$`,
  "u",
);

export function isDirectShellPositionalCarrierCommand(command: string): boolean {
  return positionalCarrier.test(trimShellBoundaryWhitespace(command));
}

export function resolveShellPositionalCarrier(argv: readonly string[], firstExpansion = Infinity) {
  const { command, valueTokenIndex } = resolveInlineCommandMatch(argv, POSIX_INLINE_COMMAND_FLAGS, {
    allowCombinedC: true,
  });
  const match = command && positionalCarrier.exec(trimShellBoundaryWhitespace(command));
  if (!match || valueTokenIndex === null) {
    return null;
  }
  const [, zero, tail] = match;
  const forwarding = tail?.trim();
  const unquoted = forwarding === "$@" || forwarding === "${@}";
  const quoted = forwarding === '"$@"' || forwarding === '"${@}"';
  const shell = normalizeExecutableToken(argv[0] ?? "");
  const splits = shell !== "zsh" && shell !== "fish";
  const globs = shell === "bash" ? bashGlobbing(argv, valueTokenIndex) : undefined;
  const extended = shell === "ksh" || globs?.extended;
  const stable = (value: string) => {
    if (!value || !splits) {
      return Boolean(value);
    }
    if (/[ \t\n]/u.test(value)) {
      return false;
    }
    return (
      globs?.disabled || (!/[*?]|\[[^[]*\]/u.test(value) && !(extended && /[+@!]\(/u.test(value)))
    );
  };
  let index = valueTokenIndex + 1;
  let executable = argv[index] ?? "";
  if (splits && zero?.startsWith("$")) {
    executable = trimShellBoundaryWhitespace(executable);
    if (unquoted) {
      while (!executable && index + 1 < argv.length) {
        executable = trimShellBoundaryWhitespace(argv[++index] ?? "");
      }
    }
    if (!executable && quoted) {
      executable = argv[++index] ?? "";
    } else if (!stable(executable)) {
      return null;
    }
  }
  if (firstExpansion <= index || !executable || executable !== executable.trim()) {
    return null;
  }
  const supplied = argv.slice(index + 1);
  const args: string[] = [];
  let expansion: number | undefined;
  const fieldSize = (value: string) => value.length + 1 + 8;
  const allSize = supplied.reduce((sum, value) => sum + fieldSize(value), 0);
  let remaining = MAX_POSITIONAL_ARGV_BYTES;
  const append = (position: number, literal: boolean) => {
    const value = supplied[position - 1] ?? "";
    if (index + position >= firstExpansion || (!literal && !stable(value))) {
      expansion ??= args.length + 1;
    }
    args.push(value);
  };
  for (const field of forwarding?.match(/[^ \t]+/gu) ?? []) {
    const literal = field.startsWith('"');
    const position = Number(/[1-9]/u.exec(field)?.[0] ?? 0);
    remaining -= position ? fieldSize(supplied[position - 1] ?? "") : allSize;
    if (remaining < 0) {
      return { executable, args: null, durable: false, firstExpansion: 1 };
    }
    if (literal && field.includes("*")) {
      if (firstExpansion < argv.length) {
        expansion ??= args.length + 1;
      }
      args.push(supplied.join(" "));
    } else if (position) {
      append(position, literal);
    } else {
      for (let i = 1; i <= supplied.length; i++) {
        append(i, literal);
      }
    }
  }
  const durable = expansion === undefined && (supplied.length ? quoted || unquoted : !forwarding);
  return { executable, args, durable, firstExpansion: expansion };
}

function powerShellSwitchKey(token: string): string | undefined {
  const text = token.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
  const prefix = /^(?:([-\u2013-\u2015])\1?|\/)/u.exec(text);
  return prefix ? text.slice(prefix[0].length).toLowerCase() : undefined;
}

function scanPowerShell(argv: readonly string[], platform?: string) {
  const windows = platform === undefined || platform === "win32";
  const legacy = platform === "win32" && normalizeExecutableToken(argv[0] ?? "") === "powershell";
  const ambiguous = { kind: "ambiguous" } as const;
  let profilesDisabled = false;
  let startup = false;
  let workingDirectory: string | undefined;
  let startupFile: { index: number; token: string } | "unbound" | undefined;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const key = powerShellSwitchKey(arg);
    const explicit = key !== undefined && POWERSHELL_FILE.has(key);
    const noProfile = profilesDisabled && !startup && startupFile === undefined;
    if (explicit || key === undefined || /[^a-z0-9?]/u.test(key)) {
      const index = explicit ? i + 1 : i;
      const token = argv[index];
      return token && token !== "-" && (explicit || !legacy)
        ? {
            kind: "file" as const,
            index,
            token: token.replaceAll("\\", "/"),
            explicit,
            noProfile,
            workingDirectory,
            startupFile,
          }
        : ambiguous;
    }
    if (POWERSHELL_COMMAND.has(key) || POWERSHELL_ENCODED.has(key)) {
      return i + 1 < argv.length
        ? { kind: "inline" as const, index: i + 1, rest: POWERSHELL_COMMAND.has(key), noProfile }
        : ambiguous;
    }
    if (POWERSHELL_NO_PROFILE.has(key)) {
      profilesDisabled = true;
    } else if (POWERSHELL_DIRECTORY.has(key)) {
      startup ||= workingDirectory !== undefined;
      workingDirectory = argv[++i];
    } else if (
      POWERSHELL_SWITCHES.has(key) ||
      (!legacy && key === "noprofileloadtime") ||
      (windows && (key === "sta" || key === "mta"))
    ) {
      continue;
    } else if (
      POWERSHELL_OPTIONS.has(key) ||
      (windows && !legacy && POWERSHELL_WINDOWS_OPTIONS.has(key))
    ) {
      i++;
    } else if (
      POWERSHELL_STARTUP_FILES.has(key) ||
      (legacy && (key === "psconsolefile" || key === "pscf"))
    ) {
      i++;
      const token = argv[i];
      startupFile =
        key === "psconsolefile" && startupFile === undefined && token && token !== "-"
          ? { index: i, token }
          : "unbound";
    } else if (
      POWERSHELL_STARTUP_OPTIONS.has(key) ||
      (legacy && POWERSHELL_LEGACY_VERSION.has(key))
    ) {
      startup = true;
      i++;
    } else if (
      POWERSHELL_STARTUP_SWITCHES.has(key) ||
      (windows && !legacy && POWERSHELL_WINDOWS_SERVER.has(key))
    ) {
      startup = true;
    } else {
      return ambiguous;
    }
  }
  return ambiguous;
}

export function resolvePowerShellInvocation(argv: readonly string[], platform?: string | null) {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  return executable === "pwsh" || executable === "powershell"
    ? scanPowerShell(argv, platform ?? process.platform)
    : undefined;
}

export function resolvePowerShellFileOperand(argv: readonly string[], platform?: string | null) {
  const invocation = resolvePowerShellInvocation(argv, platform);
  return invocation?.kind === "file" ? invocation : undefined;
}

export function canUsePowerShellScriptRule(
  file: ReturnType<typeof resolvePowerShellFileOperand>,
  cwd: string | undefined,
): boolean {
  return (
    file?.noProfile === true &&
    (file.workingDirectory === undefined || file.workingDirectory === cwd)
  );
}

export function resolvePowerShellInlineCommandMatch(argv: string[]): {
  command: string | null;
  valueTokenIndex: number | null;
} {
  const invocation = scanPowerShell(argv);
  if (invocation.kind === "ambiguous" || (invocation.kind === "file" && !invocation.explicit)) {
    return { command: null, valueTokenIndex: null };
  }
  const command =
    invocation.kind === "inline" && invocation.rest
      ? argv
          .slice(invocation.index)
          .map((arg) => arg.trim())
          .join(" ")
          .trim()
      : argv[invocation.index]?.trim();
  return { command: command || null, valueTokenIndex: invocation.index };
}

export function hasPowerShellProfileStartupBeforeInlineCommand(
  argv: string[],
  valueTokenIndex: number | null = resolvePowerShellInlineCommandMatch(argv).valueTokenIndex,
): boolean {
  const invocation = resolvePowerShellInvocation(argv);
  return (
    !invocation ||
    invocation.kind === "ambiguous" ||
    invocation.index !== valueTokenIndex ||
    !invocation.noProfile
  );
}

export function isPowerShellInlineRestCommandFlag(token: string): boolean {
  return POWERSHELL_COMMAND.has(powerShellSwitchKey(token) ?? "");
}

export function isPowerShellInlineFileCommandFlag(token: string): boolean {
  return POWERSHELL_FILE.has(powerShellSwitchKey(token) ?? "");
}

export function isPowerShellInlineEncodedCommandFlag(token: string): boolean {
  return POWERSHELL_ENCODED.has(powerShellSwitchKey(token) ?? "");
}

function visitPosixShellOptions(
  argv: readonly string[],
  shell: string,
  apply: (flag: string, enabled: boolean, name?: string) => void,
  commandIndex?: number,
) {
  const scan = createShellOptionScanner(argv);
  for (let i = 1; i < (commandIndex ?? argv.length);) {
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
            flag === "o" || flag === "O" ? (attached ?? argv[i + 1 + offset]) : undefined,
          );
        });
    }
    if (
      commandIndex === undefined &&
      (POSIX_INLINE_COMMAND_FLAGS.has(token) || parseCombinedCommandFlag(token, shell))
    ) {
      break;
    }
    i += advance;
  }
}

function bashGlobbing(argv: readonly string[], commandIndex: number) {
  let disabled = false;
  const patterns = { extglob: false, nullglob: false, nocaseglob: false };
  visitPosixShellOptions(
    argv,
    "bash",
    (flag, enabled, name) => {
      if (flag === "f" || (flag === "o" && name === "noglob")) {
        disabled = enabled;
      } else if (
        flag === "O" &&
        (name === "extglob" || name === "nullglob" || name === "nocaseglob")
      ) {
        patterns[name] = enabled;
      }
    },
    commandIndex,
  );
  return { disabled, extended: patterns.extglob || patterns.nullglob || patterns.nocaseglob };
}

export function resolvePosixShellOptions(
  argv: readonly string[],
  initial?: { autoExport: boolean; errexit: boolean; nounset: boolean },
) {
  const shell = normalizeExecutableToken(argv[0] ?? "");
  let autoExport = initial?.autoExport ?? false;
  let errexit = initial?.errexit ?? false;
  let nounset = initial?.nounset ?? false;
  visitPosixShellOptions(argv, shell, (flag, enabled, name) => {
    if (flag === "O") {
      return;
    }
    const option = shell === "zsh" ? name?.replaceAll("_", "").toLowerCase() : name;
    if (flag === "a" || option === "allexport") {
      autoExport = enabled;
    } else if (flag === "e" || option === "errexit") {
      errexit = enabled;
    } else if (flag === "u" || option === "nounset") {
      nounset = enabled;
    }
  });
  return { autoExport, errexit, nounset };
}

export function hasPosixInteractiveStartupBeforeInlineCommand(
  argv: readonly string[],
  flags: ReadonlySet<string>,
): boolean {
  return hasPosixStartupMode(argv, flags, "interactive");
}

export function hasPosixLoginStartupBeforeInlineCommand(
  argv: readonly string[],
  flags: ReadonlySet<string>,
): boolean {
  return hasPosixStartupMode(argv, flags, "login");
}

export function hasPosixLoginProfileStartup(argv: readonly string[]): boolean {
  return hasPosixStartupMode(argv, POSIX_INLINE_COMMAND_FLAGS, "profile");
}

function hasPosixStartupMode(
  argv: readonly string[],
  flags: ReadonlySet<string>,
  mode: "interactive" | "login" | "profile",
): boolean {
  const longOption = mode === "interactive" ? "--interactive" : "--login";
  const shortOption = mode === "interactive" ? "i" : "l";
  const shell = normalizeExecutableToken(argv[0] ?? "");
  const scan = createShellOptionScanner(argv);
  let sawStartupMode = false;
  for (let i = 1; i < argv.length;) {
    const { token, terminator, enabledOption } = scan(i);
    if (!token.startsWith("-") && !token.startsWith("+")) {
      return sawStartupMode;
    }
    if (mode === "profile" && token === "--noprofile" && shell === "bash") {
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
        (flags.has(token) || parseCombinedCommandFlag(token, shell) !== null))
    ) {
      return sawStartupMode;
    }
    i += advancePosixInlineOptionScan(token, shell);
  }
  return sawStartupMode;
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
