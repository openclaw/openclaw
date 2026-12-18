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
  "--block-signal",
  "--chdir",
  "--default-signal",
  "--ignore-signal",
  "--split-string",
  "--unset",
]);
const ENV_SPLIT_STRING_OPTIONS = new Set(["-S", "-s", "--split-string"]);
const ENV_SPLIT_BOUNDARY_ESCAPES = new Set(["_", "c", "f", "n", "r", "t", "v"]);
const ENV_SPLIT_WHITESPACE = new Map([
  ["_", " "],
  ["n", "\n"],
  ["t", "\t"],
]);
const ENV_STANDALONE_OPTIONS = new Set(["-0", "-i", "--ignore-environment", "--null"]);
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

function envSplitSource(payload: string): string {
  if (!/\\[_c]/u.test(payload)) {
    return payload;
  }
  const source = payload.split("");
  splitShellArgs(payload, {
    preserveEmptyQuotes: true,
    onCharacter(_index, start, end) {
      if (end !== start + 2 || start >= source.length) {
        return;
      }
      if (payload[start + 1] === "c") {
        source.length = start;
      } else if (payload[start + 1] === "_") {
        source[start] = " ";
        source[start + 1] = " ";
      }
    },
  });
  return source.join("");
}

export type EnvSplitInspection = {
  sourcesByTrailingCount?: EnvSplitToken[];
  unsplitTrailingCount?: number;
};

function resolveEnvSplitPayload(
  payload: string,
  trailingArgv: string[],
  depth: number,
  offset: number,
  inspection?: EnvSplitInspection,
): { argv: string[]; assignmentKeys: string[] } | null {
  const sourcesByTrailingCount = inspection?.sourcesByTrailingCount;
  const parent = sourcesByTrailingCount?.[trailingArgv.length];
  const tokens: EnvSplitToken[] = [];
  const source = inspection ? envSplitSource(payload) : payload;
  const decoded: string[] | undefined = inspection && /\\[nt_]/u.test(source) ? [] : undefined;
  let previousEnd = 0;
  let singleQuoted = false;
  function inspectCharacter(index: number, start: number, characterEnd: number) {
    if (start < previousEnd) {
      return;
    }
    for (let cursor = previousEnd; cursor < start; cursor++) {
      if (payload[cursor] === "'") {
        singleQuoted = !singleQuoted;
      }
    }
    const escape = !singleQuoted && source[start] === "\\" ? source[start + 1] : undefined;
    const whitespace = escape && ENV_SPLIT_WHITESPACE.get(escape);
    const end = whitespace ? start + 2 : characterEnd;
    previousEnd = end;
    if (decoded) {
      decoded[index] = (decoded[index] ?? "") + (whitespace ?? source.charAt(end - 1));
    }
    if (!sourcesByTrailingCount) {
      return;
    }
    const token: EnvSplitToken = (tokens[index] ??= {
      trailing: parent?.trailing ?? trailingArgv.length,
      start: [],
      end: [],
      separatorStart: parent?.separatorStart,
    });
    const sourceStart = parent?.start[offset + start] ?? offset + start;
    if (
      escape === "r" ||
      escape === "f" ||
      escape === "v" ||
      parent?.opaqueStarts?.has(sourceStart)
    ) {
      (token.opaqueStarts ??= new Set()).add(sourceStart);
    }
    if (source[end] !== payload[end] || (escape && ENV_SPLIT_BOUNDARY_ESCAPES.has(escape))) {
      const limit = whitespace ? (token.start.at(-1) ?? sourceStart) : sourceStart;
      token.separatorStart = Math.min(token.separatorStart ?? limit, limit);
    }
    token.start.push(sourceStart);
    token.end[token.start.length] = parent?.end[offset + end] ?? offset + end;
  }
  const innerArgv = splitShellArgs(source, {
    preserveEmptyQuotes: true,
    onCharacter: sourcesByTrailingCount || decoded ? inspectCharacter : undefined,
  });
  if (!innerArgv || (innerArgv.length === 0 && source === payload)) {
    return null;
  }
  decoded?.forEach((value, index) => {
    innerArgv[index] = value;
  });
  const carriedArgv = [...innerArgv, ...trailingArgv];
  if (inspection) {
    inspection.unsplitTrailingCount = Math.min(
      inspection.unsplitTrailingCount ?? trailingArgv.length,
      trailingArgv.length,
    );
  }
  if (sourcesByTrailingCount) {
    sourcesByTrailingCount.length = trailingArgv.length;
    tokens.forEach((token, index) => {
      sourcesByTrailingCount[carriedArgv.length - index - 1] = token;
    });
  }
  const innerEnvArgv = ["env", ...carriedArgv];
  const inner = parseEnvInvocationPrelude(innerEnvArgv, depth + 1, inspection);
  return inner
    ? {
        argv: inner.splitArgv ?? innerEnvArgv.slice(inner.commandIndex),
        assignmentKeys: inner.assignmentKeys,
      }
    : { argv: carriedArgv, assignmentKeys: [] };
}

type ParsedEnvInvocationPrelude = {
  assignmentKeys: string[];
  commandIndex: number;
  splitArgv?: string[];
  usesModifiers: boolean;
};

export type EnvSplitToken = {
  trailing: number;
  start: number[];
  end: number[];
  separatorStart?: number;
  opaqueStarts?: Set<number>;
};

function carrierAssignmentKey(
  argv: string[],
  index: number,
  inspection?: EnvSplitInspection,
  depth = 0,
): string | null {
  const token = argv[index] ?? "";
  const equals = token.indexOf("=");
  if (equals <= 0) {
    return null;
  }
  const split =
    inspection &&
    (depth > 0 || argv.length - index > (inspection.unsplitTrailingCount ?? argv.length));
  return isEnvAssignmentToken(split ? token.slice(0, equals + 1) : token)
    ? token.slice(0, equals)
    : null;
}

export function parseEnvInvocationPrelude(
  argv: string[],
  depth = 0,
  inspection?: EnvSplitInspection,
): ParsedEnvInvocationPrelude | null {
  if (depth > MAX_ENV_SPLIT_PAYLOAD_DEPTH || normalizeExecutableToken(argv[0] ?? "") !== "env") {
    return null;
  }
  let usesModifiers = false;
  let optionsAllowed = true;
  const assignmentKeys: string[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (!token) {
      return null;
    }
    const key = carrierAssignmentKey(argv, index, inspection, depth);
    if (key !== null) {
      usesModifiers = true;
      assignmentKeys.push(key);
      continue;
    }
    if (optionsAllowed && (token === "-" || token === "--")) {
      optionsAllowed = false;
      if (token === "-") {
        usesModifiers = true;
      }
      continue;
    }
    if (optionsAllowed && token.startsWith("-")) {
      const option = parseCarrierOptionToken(token, ENV_STANDALONE_OPTIONS, ENV_OPTIONS_WITH_VALUE);
      if (!option) {
        return null;
      }
      usesModifiers = true;
      const splitStringOption = option.find((entry) => ENV_SPLIT_STRING_OPTIONS.has(entry.name));
      if (splitStringOption) {
        const payloadIndex = splitStringOption.inlineValue === undefined ? index + 1 : index;
        const payload = splitStringOption.inlineValue ?? argv[payloadIndex];
        const trailingIndex = payloadIndex + 1;
        if (typeof payload !== "string") {
          return null;
        }
        const offset = payloadIndex === index ? token.length - payload.length : 0;
        const split = resolveEnvSplitPayload(
          payload,
          argv.slice(trailingIndex),
          depth,
          offset,
          inspection,
        );
        return split
          ? {
              assignmentKeys: [...assignmentKeys, ...split.assignmentKeys],
              commandIndex: trailingIndex,
              splitArgv: split.argv,
              usesModifiers,
            }
          : null;
      }
      if (option.some((entry) => ENV_OPTIONS_WITH_VALUE.has(entry.name) && !entry.hasInlineValue)) {
        index += 1;
      }
      continue;
    }
    return { assignmentKeys, commandIndex: index, usesModifiers };
  }
  return null;
}

export function envInvocationUsesModifiers(argv: string[]): boolean {
  const parsed = parseEnvInvocationPrelude(argv);
  return parsed?.usesModifiers ?? normalizeExecutableToken(argv[0] ?? "") === "env";
}

export function unwrapEnvInvocation(argv: string[]): string[] | null {
  return resolveEnvCarriedArgv(argv);
}

function resolveEnvCarriedArgv(argv: string[], inspection?: EnvSplitInspection): string[] | null {
  const parsed = parseEnvInvocationPrelude(argv, 0, inspection);
  return parsed ? (parsed.splitArgv ?? argv.slice(parsed.commandIndex)) : null;
}

export function inspectEnvInvocation(argv: string[], inspection: EnvSplitInspection = {}) {
  return resolveEnvCarriedArgv(argv, inspection);
}

function resolveCommandBuiltinCarriedArgv(argv: string[]): string[] | null {
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--") {
      return argv.slice(index + 1);
    }
    if (!token.startsWith("-")) {
      return argv.slice(index);
    }
    const normalized = parseInlineOptionToken(token).name;
    if (!COMMAND_EXECUTING_OPTIONS.has(normalized)) {
      return null;
    }
  }
  return null;
}

function resolveOptionCarrierArgv(
  argv: string[],
  inspection?: EnvSplitInspection,
): string[] | null {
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
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--" || !token.startsWith("-")) {
      let commandIndex = token === "--" ? index + 1 : index;
      if (executable === "sudo") {
        while (
          commandIndex < argv.length &&
          carrierAssignmentKey(argv, commandIndex, inspection) !== null
        ) {
          commandIndex += 1;
        }
      }
      return executable === "exec" || commandIndex < argv.length ? argv.slice(commandIndex) : null;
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
    if (option.some((entry) => optionsWithValue.has(entry.name) && !entry.hasInlineValue)) {
      index += 1;
    }
  }
  return null;
}

export function resolveCarrierCommandArgv(
  argv: string[],
  envInspection?: EnvSplitInspection,
): string[] | null {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  switch (executable) {
    case "env":
      return inspectEnvInvocation(argv, envInspection);
    case "command":
    case "builtin":
      return resolveCommandBuiltinCarriedArgv(argv);
    case "sudo":
    case "doas":
    case "exec":
      return resolveOptionCarrierArgv(argv, envInspection);
    default:
      return null;
  }
}
