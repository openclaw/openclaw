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
const POWERSHELL_SWITCHES = new Set([
  ...POWERSHELL_NO_PROFILE_FLAGS,
  ...expandPowerShellSwitchPrefixForms("nologo", "nol"),
  ...expandPowerShellSwitchPrefixForms("noninteractive", "noni"),
  ...expandPowerShellSwitchForms(["sta", "mta"]),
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

const POWERSHELL_DIRECTORY_OPTIONS = new Set([
  ...expandPowerShellSwitchPrefixForms("workingdirectory", "w"),
  ...expandPowerShellSwitchForms(["wd"]),
]);
const POWERSHELL_OPTIONS_WITH_SEPARATE_VALUES = new Set([
  ...POWERSHELL_DIRECTORY_OPTIONS,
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
  ...expandPowerShellSwitchForms(["ea", "ep", "if", "of", "pscf"]),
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
  let zshEquals = shell === "zsh";
  let posixBuiltins = false;
  let magicEqualSubst = false;
  let globSubst = false;
  let extendedGlob = false;
  let changesQuoting = false;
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
    const batch = shell === "zsh" && !shOptionLetters && /^[+-][^-o]*b/u.test(token);
    const terminator =
      batch ||
      token === "--" ||
      token === "-" ||
      (token === "+" && (shell === "zsh" || shell === "ksh" || shell === "mksh")) ||
      (shell === "zsh" && /^[+-][^-o]*-$/u.test(token));
    let enabledOption: string | undefined;
    if (shell === "zsh" && (!terminator || batch)) {
      const named = /^(?:[+-]-|[+-][^-o]*o)(.*)$/u.exec(token);
      if (named) {
        const name = (named[1] || argv[index + 1] || "").toLowerCase().replaceAll(/[_-]/gu, "");
        const negated = name.startsWith("no");
        const option = negated ? name.slice(2) : name;
        const enabled = token.startsWith("-") !== negated;
        enabledOption = enabled ? option : undefined;
        if (option === "shoptionletters") {
          shOptionLetters = enabled;
        } else if (option === "equals") {
          zshEquals = enabled;
        } else if (option === "posixbuiltins") {
          posixBuiltins = enabled;
        } else if (option === "magicequalsubst") {
          magicEqualSubst = enabled;
        } else if (option === "globsubst") {
          globSubst = enabled;
        } else if (option === "extendedglob") {
          extendedGlob = enabled;
        } else if (option === "rcquotes") {
          changesQuoting = enabled;
        }
      }
    }
    return {
      token,
      terminator,
      enabledOption,
      changesQuoting,
      globSubst,
      zshEquals,
      posixBuiltins,
      zshExpansion: magicEqualSubst || extendedGlob ? { magicEqualSubst, extendedGlob } : undefined,
    };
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

export function shortOptionFlags(token: string, shell: string): string {
  const isOption =
    token.startsWith("-") || (POSIX_SHELLS_WITH_PLUS_COMMAND.has(shell) && token.startsWith("+"));
  if (!isOption || token[1] === "-") {
    return "";
  }
  const attachedName = POSIX_SHELLS_WITH_ATTACHED_OPTION_VALUES.has(shell)
    ? token.indexOf("o")
    : -1;
  return token.slice(1, attachedName < 0 ? undefined : attachedName + 1);
}

function parseCombinedCommandFlag(
  token: string,
  shell: string,
): { attachedCommand: string | null; separateValueCount: number } | null {
  const flags = shortOptionFlags(token, shell);
  const commandFlagIndex = flags.indexOf("c");
  if (commandFlagIndex === -1 || token.includes("-", 1)) {
    return null;
  }
  const suffix = (shell === "zsh" ? flags : token.slice(1)).slice(commandFlagIndex + 1);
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

export type PosixStartup = "login" | "interactive" | null;

function scanInlineCommand(
  argv: readonly string[],
  flags: ReadonlySet<string>,
  options: {
    allowCombinedC?: boolean;
    isOptionToken?: (token: string) => boolean;
    restValueFlags?: ReadonlySet<string>;
    stopAtFirstNonOption?: boolean;
    valueOptions?: ReadonlySet<string>;
  } = {},
): {
  command: string | null;
  valueTokenIndex: number | null;
  startup: PosixStartup;
  positionalIndex?: number;
  unsafeStartup?: boolean;
  changesQuoting?: boolean;
  globSubst?: boolean;
  extglob?: boolean;
  zshExpansion?: { magicEqualSubst: boolean; extendedGlob: boolean };
  zshEquals?: boolean;
  posixBuiltins?: boolean;
  postCommandOptions?: boolean;
  keywordMode?: boolean;
} {
  let startup: PosixStartup = null;
  let keywordMode = false;
  let extglob = false;
  let unsafeStartup = false;
  const noteOption = (token: string, index: number, enabledOption?: string) => {
    const letters = shortOptionFlags(token, shell);
    const shortFlags = token.startsWith("-") ? letters : "";
    if ((shell === "bash" || shell === "sh") && letters && !letters.includes("-")) {
      keywordMode ||= shortFlags.includes("k");
      countSeparateValueOptionChars(token, shell, (flag, offset) => {
        const name = argv[index + 1 + offset];
        if (flag === "O" && name === "extglob") {
          extglob = token.startsWith("-");
        } else if (flag === "o" && name === "keyword" && token.startsWith("-")) {
          keywordMode = true;
        }
      });
    }
    if (
      token === "--interactive" ||
      shortFlags.includes("i") ||
      enabledOption === "interactive" ||
      token === "-ointeractive"
    ) {
      startup = "interactive";
    } else if (
      !startup &&
      (token === "--login" ||
        enabledOption === "login" ||
        shortFlags.includes("l") ||
        ((shell === "bash" || shell === "sh") && /^\+[^-]*l/u.test(token)))
    ) {
      startup = "login";
    }
    if (
      startup === "interactive" ||
      enabledOption === "stdin" ||
      shortFlags.includes("s") ||
      /^--(?:stdin|init-file|rcfile|startup-file|startup-script)(?:=|$)/iu.test(token)
    ) {
      unsafeStartup = true;
    }
  };
  const shell = normalizeExecutableToken(argv[0] ?? "");
  const scan = createShellOptionScanner(argv, options.allowCombinedC === true);
  const scanAfterC = options.allowCombinedC && POSIX_SHELLS_WITH_PLUS_COMMAND.has(shell);
  for (let i = 1; i < argv.length;) {
    let option = scan(i, options.allowCombinedC ? argv[i] : argv[i]?.trim());
    const { token, terminator, enabledOption } = option;
    if (options.allowCombinedC && (!token || (token === "+" && !scanAfterC))) {
      break;
    }
    if (!token) {
      i += 1;
      continue;
    }
    const lower = normalizeLowercaseStringOrEmpty(token);
    const comparableToken = options.allowCombinedC ? token : lower;
    if (options.allowCombinedC && comparableToken !== "--") {
      noteOption(token, i, enabledOption);
    }
    const exact = flags.has(comparableToken);
    const combined =
      !exact && options.allowCombinedC ? parseCombinedCommandFlag(token, shell) : null;
    if (exact || combined) {
      if (combined && combined.attachedCommand !== null) {
        return {
          command: trimShellBoundaryWhitespace(combined.attachedCommand) || null,
          valueTokenIndex: i,
          keywordMode,
          changesQuoting: option.changesQuoting,
          globSubst: option.globSubst,
          extglob,
          zshExpansion: option.zshExpansion,
          zshEquals: option.zshEquals,
          posixBuiltins: option.posixBuiltins,
          startup,
          unsafeStartup,
        };
      }
      const firstValue = i + 1 + (combined?.separateValueCount ?? 0);
      let commandIndex = firstValue;
      if (scanAfterC && !terminator) {
        while (commandIndex < argv.length) {
          const next = scan(commandIndex);
          if (!next.token.startsWith("-") && !next.token.startsWith("+")) {
            break;
          }
          noteOption(next.token, commandIndex, next.enabledOption);
          option = next;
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
          : options.allowCombinedC
            ? trimShellBoundaryWhitespace(argv[commandIndex] ?? "")
            : argv[commandIndex]?.trim();
      return {
        command: command || null,
        valueTokenIndex,
        startup,
        unsafeStartup,
        changesQuoting: option.changesQuoting,
        globSubst: option.globSubst,
        extglob,
        zshExpansion: option.zshExpansion,
        zshEquals: option.zshEquals,
        posixBuiltins: option.posixBuiltins,
        postCommandOptions: commandIndex !== firstValue,
        keywordMode,
      };
    }
    if (terminator) {
      const index = i + advancePosixInlineOptionScan(token, shell);
      if (options.allowCombinedC && index < argv.length) {
        return {
          command: null,
          valueTokenIndex: null,
          startup,
          positionalIndex: index,
          unsafeStartup,
        };
      }
      break;
    }
    if (options.valueOptions?.has(lower)) {
      i += 2;
      continue;
    }
    const isOptionToken =
      options.isOptionToken?.(token) ?? (token.startsWith("-") || token.startsWith("+"));
    if (options.stopAtFirstNonOption && !isOptionToken) {
      return {
        command: null,
        valueTokenIndex: null,
        startup,
        positionalIndex: i,
        unsafeStartup,
      };
    }
    if (options.allowCombinedC && !token.startsWith("-") && !token.startsWith("+")) {
      break;
    }
    i += options.allowCombinedC ? advancePosixInlineOptionScan(token, shell) : 1;
  }
  return { command: null, valueTokenIndex: null, startup: null, unsafeStartup };
}

export function resolveInlineCommandMatch(...args: Parameters<typeof scanInlineCommand>) {
  const { command, valueTokenIndex } = scanInlineCommand(...args);
  return { command, valueTokenIndex };
}

export function resolvePosixInlineCommand(argv: readonly string[], supportsPlusOptions = true) {
  return scanInlineCommand(argv, POSIX_INLINE_COMMAND_FLAGS, {
    allowCombinedC: true,
    stopAtFirstNonOption: true,
    isOptionToken: (token) =>
      token.startsWith("-") || (supportsPlusOptions && token.startsWith("+")),
  });
}

export function parseShellPositionalCarrier(command: string, shell?: string) {
  const words = trimShellBoundaryWhitespace(command).split(/[ \t]+/u);
  const commandPrefix = shell === "zsh" && words[0] === "command";
  const start = words[0] === "exec" || commandPrefix ? (words[1] === "--" ? 2 : 1) : 0;
  const slots: { position: string; quoted: boolean }[] = [];
  for (let i = start; i < words.length; i++) {
    const match = /^("?)\$(?:([0-9@*])|\{([0-9@*])\})\1$/u.exec(words[i] ?? "");
    const position = match?.[2] ?? match?.[3];
    if (!position || (position === "0") !== (i === start)) {
      return null;
    }
    slots.push({ position, quoted: Boolean(match?.[1]) });
  }
  return slots.length
    ? { slots, execOptions: start === 1, execTerminator: start === 2, commandPrefix }
    : null;
}

export function hasPositionalGlob(
  word: string,
  inline: ReturnType<typeof resolvePosixInlineCommand>,
) {
  return (
    (inline.globSubst === true && /[^\w./:+-]/u.test(word)) ||
    /[*?[]/u.test(word) ||
    (inline.extglob === true && /[!+@]\(/u.test(word))
  );
}

export function resolveShellPositionalTarget(
  argv: readonly string[],
  inline: ReturnType<typeof resolvePosixInlineCommand>,
  carrier = inline.command ? parseShellPositionalCarrier(inline.command) : null,
): { argvIndex: number; exactTail: boolean } | "unstable" | null {
  if (!carrier || inline.valueTokenIndex === null) {
    return null;
  }
  const { slots, execOptions } = carrier;
  const index = inline.valueTokenIndex + 1;
  const token = argv[index];
  if (
    !token ||
    (carrier.execTerminator &&
      !["bash", "zsh"].includes(normalizeExecutableToken(argv[0] ?? ""))) ||
    (execOptions && token.startsWith("-")) ||
    (!slots[0]?.quoted && (/\s/u.test(token) || hasPositionalGlob(token, inline)))
  ) {
    return "unstable";
  }
  const exactTail =
    index + 1 === argv.length
      ? slots.length === 1
      : slots.length === 2 && slots[1]?.position === "@" && slots[1].quoted;
  return { argvIndex: index, exactTail };
}

function scanPowerShellCommand(argv: string[]) {
  return scanInlineCommand(argv, POWERSHELL_INLINE_COMMAND_FLAGS, {
    isOptionToken: (token) => {
      const flag = normalizeLowercaseStringOrEmpty(token);
      return POWERSHELL_SWITCHES.has(flag) || POWERSHELL_UNREVIEWED_STARTUP_FLAGS.has(flag);
    },
    restValueFlags: POWERSHELL_INLINE_REST_COMMAND_FLAGS,
    stopAtFirstNonOption: true,
    valueOptions: POWERSHELL_OPTIONS_WITH_SEPARATE_VALUES,
  });
}

export function resolvePowerShellInlineCommandMatch(argv: string[]) {
  const { command, valueTokenIndex } = scanPowerShellCommand(argv);
  return { command, valueTokenIndex };
}

export function resolvePowerShellFileInvocation(argv: string[]) {
  const { valueTokenIndex, positionalIndex } = scanPowerShellCommand(argv);
  const argvIndex = valueTokenIndex ?? positionalIndex;
  if (
    argvIndex === undefined ||
    (valueTokenIndex === null && isPowerShellOptionToken(argv[argvIndex] ?? "")) ||
    (valueTokenIndex !== null && !isPowerShellInlineFileCommandFlag(argv[argvIndex - 1] ?? "")) ||
    !argv[argvIndex] ||
    argv[argvIndex] === "-"
  ) {
    return null;
  }
  const end = valueTokenIndex === null ? argvIndex : argvIndex - 1;
  return { argvIndex, ...powerShellStartup(argv, end) };
}

function powerShellStartup(argv: string[], end: number) {
  let profilesDisabled = false;
  let changesDirectory = false;
  for (let index = 1; index < end;) {
    const rawToken = argv[index] ?? "";
    const token = normalizeLowercaseStringOrEmpty(rawToken.split(/[=:]/u, 1)[0]);
    if (
      rawToken === "--" ||
      rawToken === "-" ||
      !isPowerShellOptionToken(rawToken) ||
      POWERSHELL_UNREVIEWED_STARTUP_FLAGS.has(token)
    ) {
      return { changesDirectory, hasStartup: true };
    }
    if (POWERSHELL_NO_PROFILE_FLAGS.has(token) && rawToken.length === token.length) {
      profilesDisabled = true;
    }
    changesDirectory ||= POWERSHELL_DIRECTORY_OPTIONS.has(token);
    index +=
      rawToken.length === token.length && POWERSHELL_OPTIONS_WITH_SEPARATE_VALUES.has(token)
        ? 2
        : 1;
  }
  return { changesDirectory, hasStartup: !profilesDisabled };
}

export function hasPowerShellProfileStartupBeforeInlineCommand(
  argv: string[],
  valueTokenIndex: number | null = resolvePowerShellInlineCommandMatch(argv).valueTokenIndex,
): boolean {
  return valueTokenIndex === null || powerShellStartup(argv, valueTokenIndex - 1).hasStartup;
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
