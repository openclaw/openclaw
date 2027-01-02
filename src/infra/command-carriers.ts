import { splitShellArgs } from "../utils/shell-argv.js";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";
import { parseInlineOptionToken } from "./inline-option-token.js";

export const SOURCE_EXECUTABLES = new Set([".", "source"]);

const MAX_ENV_SPLIT_PAYLOAD_DEPTH = 32;

const COMMAND_EXECUTING_OPTIONS = new Set(["-p"]);
const ENV_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-P",
  "-S",
  "-s",
  "-u",
  "--argv0",
  "--chdir",
  "--split-string",
  "--unset",
]);
const ENV_SPLIT_STRING_OPTIONS = new Set(["-S", "-s", "--split-string"]);
const ENV_STANDALONE_OPTIONS = new Set([
  "-0",
  "-i",
  "-v",
  "--block-signal",
  "--debug",
  "--default-signal",
  "--ignore-environment",
  "--ignore-signal",
  "--null",
]);
const SUDO_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-D",
  "-g",
  "-h",
  "-p",
  "-R",
  "-T",
  "-U",
  "-u",
  "--chdir",
  "--chroot",
  "--close-from",
  "--command-timeout",
  "--group",
  "--host",
  "--other-user",
  "--prompt",
  "--role",
  "--type",
  "--user",
]);
const SUDO_STANDALONE_OPTIONS = new Set([
  "-A",
  "-B",
  "-b",
  "-E",
  "-H",
  "-i",
  "-k",
  "-N",
  "-n",
  "-P",
  "-S",
  "-s",
  "--askpass",
  "--background",
  "--bell",
  "--login",
  "--no-update",
  "--non-interactive",
  "--preserve-env",
  "--preserve-groups",
  "--reset-home",
  "--reset-timestamp",
  "--set-home",
  "--shell",
  "--stdin",
]);
const SUDO_NON_EXEC_OPTIONS = new Set([
  "-K",
  "-l",
  "-V",
  "-v",
  "-e",
  "--edit",
  "--help",
  "--list",
  "--remove-timestamp",
  "--validate",
  "--version",
]);
const DOAS_OPTIONS_WITH_VALUE = new Set(["-a", "-C", "-u"]);
const DOAS_STANDALONE_OPTIONS = new Set(["-L", "-n", "-s"]);
const EXEC_OPTIONS_WITH_VALUE = new Set(["-a"]);
const EXEC_STANDALONE_OPTIONS = new Set(["-c", "-l"]);

export function isEnvAssignmentToken(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(token);
}

type ParsedCarrierOption = {
  name: string;
  hasInlineValue: boolean;
  inlineValue?: string;
};

function parseCarrierOptionToken(
  token: string,
  standaloneOptions: ReadonlySet<string>,
  optionsWithValue: ReadonlySet<string>,
  nonExecutingOptions: ReadonlySet<string> = new Set(),
): ParsedCarrierOption[] | null {
  if (token.startsWith("--")) {
    const option = parseInlineOptionToken(token);
    const name = option.name;
    if (nonExecutingOptions.has(name)) {
      return null;
    }
    if (standaloneOptions.has(name) || optionsWithValue.has(name)) {
      return [option];
    }
    return null;
  }

  if (!/^-[A-Za-z0-9]/u.test(token)) {
    return null;
  }

  const options: ParsedCarrierOption[] = [];
  for (let index = 1; index < token.length; index += 1) {
    const name = `-${token[index] ?? ""}`;
    if (nonExecutingOptions.has(name)) {
      return null;
    }
    if (optionsWithValue.has(name)) {
      options.push({
        name,
        hasInlineValue: index < token.length - 1,
        inlineValue: index < token.length - 1 ? token.slice(index + 1) : undefined,
      });
      return options;
    }
    if (standaloneOptions.has(name)) {
      options.push({ name, hasInlineValue: false });
      continue;
    }
    return null;
  }
  return options.length > 0 ? options : null;
}

function resolveEnvSplitPayload(
  payload: string,
  argv: string[],
  payloadIndex: number,
  depth: number,
) {
  if (/[\\$]|[^\S \t]/u.test(payload)) {
    return null;
  }
  const innerArgv = splitShellArgs(payload, { rejectShellSyntax: payload.includes("#") });
  if (!innerArgv || innerArgv.length === 0) {
    return null;
  }
  const carriedArgv = [...innerArgv, ...argv.slice(payloadIndex + 1)];
  const innerEnvArgv = ["env", ...carriedArgv];
  const { prelude, uncertainCwd } = inspectEnvInvocation(innerEnvArgv, depth + 1);
  const index = prelude?.literalCommandIndex;
  return {
    argv: prelude ? (prelude.splitArgv ?? innerEnvArgv.slice(prelude.commandIndex)) : carriedArgv,
    literalCommandIndex:
      index !== undefined && index > innerArgv.length
        ? payloadIndex + index - innerArgv.length
        : undefined,
    assignmentKeys: prelude?.assignmentKeys ?? [],
    uncertainCwd,
  };
}

type ParsedEnvInvocationPrelude = {
  assignmentKeys: string[];
  commandIndex: number;
  literalCommandIndex?: number;
  splitArgv?: string[];
  usesModifiers: boolean;
};

export function parseEnvInvocationPrelude(
  argv: string[],
  depth = 0,
): ParsedEnvInvocationPrelude | null {
  return inspectEnvInvocation(argv, depth).prelude;
}

export function inspectEnvInvocation(
  argv: string[],
  depth = 0,
): { prelude: ParsedEnvInvocationPrelude | null; uncertainCwd: boolean; changesLookup?: boolean } {
  if (
    normalizeExecutableToken(argv[0] ?? "") !== "env" ||
    (argv.length === 2 && (argv[1] === "--help" || argv[1] === "--version"))
  ) {
    return { prelude: null, uncertainCwd: false };
  }
  if (depth > MAX_ENV_SPLIT_PAYLOAD_DEPTH) {
    return { prelude: null, uncertainCwd: true };
  }
  let usesModifiers = false;
  let uncertainCwd = false;
  let changesLookup = false;
  let optionsAllowed = true;
  const assignmentKeys: string[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (!token) {
      return { prelude: null, uncertainCwd: true };
    }
    const equals = token.indexOf("=");
    if (equals >= 0 && (!optionsAllowed || !token.startsWith("-"))) {
      if (equals === 0) {
        return { prelude: null, uncertainCwd: true };
      }
      optionsAllowed = false;
      usesModifiers = true;
      assignmentKeys.push(token.slice(0, equals));
      continue;
    }
    if (optionsAllowed && (token === "-" || token === "--")) {
      optionsAllowed = false;
      if (token === "-") {
        usesModifiers = true;
        changesLookup = true;
      }
      continue;
    }
    if (optionsAllowed && token.startsWith("-")) {
      const option = parseCarrierOptionToken(token, ENV_STANDALONE_OPTIONS, ENV_OPTIONS_WITH_VALUE);
      if (!option) {
        return { prelude: null, uncertainCwd: true };
      }
      usesModifiers = true;
      uncertainCwd ||= option.some(({ name }) => name === "-C" || name === "--chdir");
      changesLookup ||= option.some(
        ({ name, inlineValue }) =>
          name === "-i" ||
          name === "--ignore-environment" ||
          name === "-P" ||
          ((name === "-u" || name === "--unset") &&
            isExecutableSearchKey(inlineValue ?? argv[index + 1])),
      );
      const splitStringOption = option.find((entry) => ENV_SPLIT_STRING_OPTIONS.has(entry.name));
      if (splitStringOption) {
        const payloadIndex = splitStringOption.inlineValue === undefined ? index + 1 : index;
        const payload = splitStringOption.inlineValue ?? argv[payloadIndex];
        const split =
          typeof payload === "string"
            ? resolveEnvSplitPayload(payload, argv, payloadIndex, depth)
            : null;
        if (!split) {
          return { prelude: null, uncertainCwd: true };
        }
        return {
          uncertainCwd: uncertainCwd || split.uncertainCwd,
          changesLookup: true,
          prelude: {
            assignmentKeys: [...assignmentKeys, ...split.assignmentKeys],
            commandIndex: payloadIndex + 1,
            literalCommandIndex: split.literalCommandIndex,
            splitArgv: split.argv,
            usesModifiers,
          },
        };
      }
      if (option.some((entry) => ENV_OPTIONS_WITH_VALUE.has(entry.name) && !entry.hasInlineValue)) {
        index += 1;
      }
      continue;
    }
    return {
      prelude: { assignmentKeys, commandIndex: index, literalCommandIndex: index, usesModifiers },
      uncertainCwd,
      changesLookup: changesLookup || assignmentKeys.some(isExecutableSearchKey),
    };
  }
  return { prelude: null, uncertainCwd };
}

function isExecutableSearchKey(key: string | undefined): boolean {
  return (
    key === "PATH" ||
    (typeof process !== "undefined" &&
      process.platform === "win32" &&
      /^(?:path|pathext)$/iu.test(key ?? ""))
  );
}

export function envInvocationUsesModifiers(argv: string[]): boolean {
  const parsed = parseEnvInvocationPrelude(argv);
  return parsed?.usesModifiers ?? normalizeExecutableToken(argv[0] ?? "") === "env";
}

export function unwrapEnvInvocation(argv: string[]): string[] | null {
  return resolveEnvCarriedArgv(argv);
}

function resolveEnvCarriedArgv(argv: string[], depth = 0): string[] | null {
  const parsed = parseEnvInvocationPrelude(argv, depth);
  return parsed ? (parsed.splitArgv ?? argv.slice(parsed.commandIndex)) : null;
}

const SHELL_BUILTINS = new Set(
  ": . [ alias bg break builtin cd command continue echo eval exec exit export false fc fg getopts hash jobs kill printf pwd read readonly return set shift test times trap true type ulimit umask unalias unset wait".split(
    " ",
  ),
);

const BASH_BUILTINS = new Set(
  "bind caller compgen complete declare dirs disown enable help history let local logout popd pushd shopt source suspend typeset".split(
    " ",
  ),
);
const ZSH_BUILTINS = new Set(
  "autoload bindkey bye chdir declare dirs disable disown emulate enable float functions getln history integer let limit local log logout noglob popd print pushd pushln rehash sched setopt source suspend ttyctl typeset unfunction unhash unlimit unsetopt vared whence where which zcompile zle zmodload".split(
    " ",
  ),
);

const KSH_BUILTINS = new Set(
  "alarm disown enum hist let login newgrp print sleep typeset vmap vpath whence".split(" "),
);
const MKSH_BUILTINS = new Set(
  "bind global integer let local print realpath rename source suspend typeset whence".split(" "),
);
const FISH_BUILTINS = new Set(
  "abbr and argparse begin bind block breakpoint builtin case cd command commandline complete contains continue count disown echo else emit end eval exec exit false fg for function functions history if jobs math not or path printf pwd random read realpath return set set_color source status string switch test time true type ulimit wait while".split(
    " ",
  ),
);

export function isSystemRunShellBuiltin(
  token: string,
  shell: string,
  mac: boolean,
  resolvedShell?: string,
): boolean | null {
  const name = normalizeExecutableToken(shell);
  if (name === "fish") {
    return FISH_BUILTINS.has(token);
  }
  if (SHELL_BUILTINS.has(token)) {
    return true;
  }
  if (name === "mksh") {
    return MKSH_BUILTINS.has(token);
  }
  if (name === "ksh") {
    if (KSH_BUILTINS.has(token) && !MKSH_BUILTINS.has(token) && resolvedShell !== "/bin/ksh") {
      return null;
    }
    return KSH_BUILTINS.has(token);
  }
  if (name === "bash" && ["mapfile", "readarray", "compopt"].includes(token)) {
    if (!mac) {
      return true;
    }
    if (resolvedShell === "/bin/bash") {
      return false;
    }
    if (!resolvedShell) {
      return shell !== "/bin/bash";
    }
    const version = /^\/(?:opt\/homebrew|usr\/local)\/Cellar\/bash\/(\d+)\.[^/]+\/bin\/bash$/u.exec(
      resolvedShell,
    );
    return version ? Number(version[1]) >= 4 : null;
  }
  if (name === "bash" || (mac && name === "sh")) {
    return BASH_BUILTINS.has(token);
  }
  return name === "zsh" && ZSH_BUILTINS.has(token);
}

export function resolveCommandBuiltinTargetIndex(argv: string[], from: number): number | null {
  for (let index = from + 1; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--") {
      return index + 1;
    }
    if (!token.startsWith("-")) {
      return index;
    }
    const normalized = parseInlineOptionToken(token).name;
    if (!COMMAND_EXECUTING_OPTIONS.has(normalized)) {
      return null;
    }
  }
  return null;
}

export function resolveOptionCarrier(argv: string[]) {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  const profile: readonly [ReadonlySet<string>, ReadonlySet<string>, ReadonlySet<string>?] | null =
    executable === "sudo"
      ? [SUDO_STANDALONE_OPTIONS, SUDO_OPTIONS_WITH_VALUE, SUDO_NON_EXEC_OPTIONS]
      : executable === "doas"
        ? [DOAS_STANDALONE_OPTIONS, DOAS_OPTIONS_WITH_VALUE]
        : executable === "exec"
          ? [EXEC_STANDALONE_OPTIONS, EXEC_OPTIONS_WITH_VALUE]
          : null;
  if (!profile) {
    return null;
  }
  const [standaloneOptions, optionsWithValue, nonExecutingOptions] = profile;
  let clearsEnvironment = false;
  let login = false;
  let argv0: string | undefined;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--" || !token.startsWith("-")) {
      const commandArgv = argv.slice(token === "--" ? index + 1 : index);
      if (executable !== "sudo") {
        if (executable === "exec") {
          return { argv: commandArgv, clearsEnvironment, login, argv0 };
        }
        return commandArgv.length > 0 ? { argv: commandArgv, clearsEnvironment } : null;
      }
      let assignmentIndex = 0;
      while (
        assignmentIndex < commandArgv.length &&
        isEnvAssignmentToken(commandArgv[assignmentIndex] ?? "")
      ) {
        assignmentIndex += 1;
      }
      return assignmentIndex < commandArgv.length
        ? { argv: commandArgv.slice(assignmentIndex), clearsEnvironment }
        : null;
    }
    const option = parseCarrierOptionToken(
      token,
      standaloneOptions,
      optionsWithValue,
      nonExecutingOptions,
    );
    if (!option) {
      return null;
    }
    if (executable === "exec") {
      for (const entry of option) {
        clearsEnvironment ||= entry.name === "-c";
        login ||= entry.name === "-l";
        if (entry.name === "-a") {
          argv0 = entry.inlineValue ?? argv[index + 1];
        }
      }
    }
    if (option.some((entry) => optionsWithValue.has(entry.name) && !entry.hasInlineValue)) {
      index += 1;
    }
  }
  return null;
}

export function resolveCarrierCommandArgv(argv: string[]): string[] | null {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  switch (executable) {
    case "env":
      return resolveEnvCarriedArgv(argv);
    case "command":
    case "builtin": {
      const index = resolveCommandBuiltinTargetIndex(argv, 0);
      return index === null ? null : argv.slice(index);
    }
    case "sudo":
    case "doas":
    case "exec":
      return resolveOptionCarrier(argv)?.argv ?? null;
    default:
      return null;
  }
}
