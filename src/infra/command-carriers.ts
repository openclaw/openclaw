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
  "--block-signal",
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
  trailingArgv: string[],
  depth: number,
): {
  argv: string[];
  assignmentKeys: string[];
  uncertainCwd: boolean;
  pythonInspect?: boolean;
  literal: boolean;
} | null {
  const innerArgv = splitShellArgs(payload);
  if (!innerArgv || innerArgv.length === 0) {
    return null;
  }
  const carriedArgv = [...innerArgv, ...trailingArgv];
  const innerEnvArgv = ["env", ...carriedArgv];
  const { prelude, uncertainCwd, pythonInspect } = inspectEnvInvocation(innerEnvArgv, depth + 1);
  return {
    argv: prelude ? (prelude.splitArgv ?? innerEnvArgv.slice(prelude.commandIndex)) : carriedArgv,
    assignmentKeys: prelude?.assignmentKeys ?? [],
    literal: !prelude?.splitArgv && !/["'\\$#]|[^\S \t]/u.test(payload),
    pythonInspect,
    uncertainCwd,
  };
}

type ParsedEnvInvocationPrelude = {
  assignmentKeys: string[];
  commandIndex: number;
  splitArgv?: string[];
  literalSplit?: boolean;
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
): {
  prelude: ParsedEnvInvocationPrelude | null;
  uncertainCwd: boolean;
  changesLookup?: boolean;
  pythonInspect?: boolean;
} {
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
  let pythonInspect: boolean | undefined;
  let optionsAllowed = true;
  const assignmentKeys: string[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (!token) {
      return { prelude: null, uncertainCwd: true };
    }
    const equals = token.indexOf("=");
    if (equals !== -1 && (!optionsAllowed || !token.startsWith("-"))) {
      optionsAllowed = false;
      usesModifiers = true;
      const key = token.slice(0, equals);
      assignmentKeys.push(key);
      if (key === "PYTHONINSPECT") {
        pythonInspect = equals + 1 < token.length;
      }
      continue;
    }
    if (optionsAllowed && (token === "-" || token === "--")) {
      optionsAllowed = false;
      if (token === "-") {
        usesModifiers = true;
        changesLookup = true;
        pythonInspect = false;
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
      if (
        option.some(
          ({ name, inlineValue }) =>
            name === "-i" ||
            name === "--ignore-environment" ||
            ((name === "-u" || name === "--unset") &&
              (inlineValue ?? argv[index + 1]) === "PYTHONINSPECT"),
        )
      ) {
        pythonInspect = false;
      }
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
        const trailingIndex = payloadIndex + 1;
        const split =
          typeof payload === "string"
            ? resolveEnvSplitPayload(payload, argv.slice(trailingIndex), depth)
            : null;
        if (!split) {
          return { prelude: null, uncertainCwd: true };
        }
        return {
          uncertainCwd: uncertainCwd || split.uncertainCwd,
          changesLookup: true,
          pythonInspect: split.pythonInspect ?? pythonInspect,
          prelude: {
            assignmentKeys: [...assignmentKeys, ...split.assignmentKeys],
            commandIndex: trailingIndex,
            splitArgv: split.argv,
            literalSplit: split.literal,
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
      prelude: { assignmentKeys, commandIndex: index, usesModifiers },
      uncertainCwd,
      changesLookup: changesLookup || assignmentKeys.some(isExecutableSearchKey),
      pythonInspect,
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
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--" || !token.startsWith("-")) {
      const commandArgv = argv.slice(token === "--" ? index + 1 : index);
      if (executable !== "sudo") {
        return executable === "exec" || commandArgv.length > 0
          ? { argv: commandArgv, clearsEnvironment }
          : null;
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
    clearsEnvironment ||= executable === "exec" && option.some((entry) => entry.name === "-c");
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
