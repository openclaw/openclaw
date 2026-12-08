import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { isBunRuntime, isNodeRuntime } from "../daemon/runtime-binary.js";
import {
  consumeRootOptionToken,
  FLAG_TERMINATOR,
  getRootOptionAwareCommandPath,
  isValueToken,
} from "../infra/cli-root-options.js";

export { rewriteUpdateFlagArgv } from "../infra/cli-root-options.js";

const HELP_FLAGS = new Set(["-h", "--help"]);
const ROOT_VERSION_ALIAS_FLAGS = new Set(["-v"]);
const VERSION_FLAGS = new Set(["-V", "--version", ...ROOT_VERSION_ALIAS_FLAGS]);

export function hasFlag(argv: string[], name: string): boolean {
  const args = argv.slice(2);
  for (const arg of args) {
    if (arg === FLAG_TERMINATOR) {
      break;
    }
    if (arg === name) {
      return true;
    }
  }
  return false;
}

export function hasRootVersionAlias(argv: string[]): boolean {
  return isRootInvocationForFlags(argv, ROOT_VERSION_ALIAS_FLAGS);
}

/** `--json` selects machine-readable version output (`openclaw --version --json`). */
export function isRootVersionInvocation(argv: string[]): boolean {
  return isRootInvocationForFlags(argv, VERSION_FLAGS, "--json");
}

function isRootInvocationForFlags(
  argv: string[],
  targetFlags: ReadonlySet<string>,
  modifierFlag?: string,
): boolean {
  const args = argv.slice(2);
  let hasTarget = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) {
      continue;
    }
    if (arg === FLAG_TERMINATOR) {
      break;
    }
    if (targetFlags.has(arg)) {
      hasTarget = true;
      continue;
    }
    if (arg === modifierFlag) {
      continue;
    }
    const consumed = consumeRootOptionToken(args, i);
    if (consumed > 0) {
      i += consumed - 1;
      continue;
    }
    // Unknown flags and subcommand-scoped help/version should fall back to Commander.
    return false;
  }
  return hasTarget;
}

export function isRootHelpInvocation(argv: string[]): boolean {
  return isRootInvocationForFlags(argv, HELP_FLAGS);
}

/** Match fast-path command help only when no command option can own the help token as a value. */
export function isSimpleCommandHelpInvocation(
  argv: string[],
  commandNames: ReadonlySet<string>,
): boolean {
  const args = argv.slice(2);
  let commandSeen = false;
  let helpSeen = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg || arg === FLAG_TERMINATOR) {
      return false;
    }
    const rootConsumed = commandSeen ? 0 : consumeRootOptionToken(args, index);
    if (rootConsumed > 0) {
      index += rootConsumed - 1;
      continue;
    }
    if (HELP_FLAGS.has(arg)) {
      if (!commandSeen) {
        return false;
      }
      helpSeen = true;
      continue;
    }
    if (arg.startsWith("-") || commandSeen) {
      return false;
    }
    if (!commandNames.has(arg)) {
      return false;
    }
    commandSeen = true;
  }
  return commandSeen && helpSeen;
}

function isPossibleCommandOptionValue(
  remainingArgs: readonly string[],
  optionIndex: number,
): boolean {
  const previous = remainingArgs[optionIndex - 1];
  if (!previous?.startsWith("-") || previous === FLAG_TERMINATOR) {
    return false;
  }
  return !previous.includes("=");
}

function consumeRootLogLevelToken(args: readonly string[], index: number): number {
  const arg = args[index];
  if (!arg || arg === FLAG_TERMINATOR) {
    return 0;
  }
  if (arg.startsWith("--log-level=")) {
    return arg.slice("--log-level=".length).trim() ? 1 : 0;
  }
  if (arg === "--log-level") {
    return isValueToken(args[index + 1]) ? 2 : 0;
  }
  return 0;
}

function normalizeRootOptionArgv(
  argv: string[],
  consumeOption: (args: readonly string[], index: number) => number,
  shouldPreserve: (
    remainingArgs: readonly string[],
    index: number,
    consumed: number,
  ) => boolean | undefined,
): string[] {
  const prefix = argv.slice(0, 2);
  const args = argv.slice(2);
  let rootPrefixEnd = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg || arg === FLAG_TERMINATOR) {
      break;
    }
    const consumed = consumeRootOptionToken(args, index);
    if (consumed <= 0) {
      break;
    }
    rootPrefixEnd = index + consumed;
    index += consumed - 1;
  }
  const rootPrefix = args.slice(0, rootPrefixEnd);
  const remainingArgs = args.slice(rootPrefixEnd);
  const movedArgs: string[] = [];
  const nextArgs: string[] = [];
  for (let index = 0; index < remainingArgs.length; index += 1) {
    const arg = remainingArgs.at(index);
    if (arg === undefined) {
      break;
    }
    if (arg === FLAG_TERMINATOR) {
      nextArgs.push(...remainingArgs.slice(index));
      break;
    }
    const consumed = consumeOption(remainingArgs, index);
    if (consumed > 0) {
      // Commander accepts dash-prefixed option values. Early callers preserve
      // possible values; the final parse uses the registered command metadata.
      const preserve =
        shouldPreserve(remainingArgs, index, consumed) ??
        isPossibleCommandOptionValue(remainingArgs, index);
      const tokens = remainingArgs.slice(index, index + consumed);
      if (preserve) {
        nextArgs.push(...tokens);
      } else {
        movedArgs.push(...tokens);
      }
      index += consumed - 1;
      continue;
    }
    nextArgs.push(arg);
  }

  if (movedArgs.length === 0) {
    return argv;
  }
  return [...prefix, ...rootPrefix, ...movedArgs, ...nextArgs];
}

export function normalizeRootNoColorArgv(
  argv: string[],
  options: {
    shouldPreserveNoColor?: (params: {
      remainingArgs: readonly string[];
      noColorIndex: number;
    }) => boolean;
  } = {},
): string[] {
  return normalizeRootOptionArgv(
    argv,
    (args, index) => (args[index] === "--no-color" ? 1 : 0),
    (remainingArgs, noColorIndex) =>
      options.shouldPreserveNoColor?.({ remainingArgs, noColorIndex }),
  );
}

export function normalizeRootLogLevelArgv(
  argv: string[],
  options: {
    shouldPreserveLogLevel?: (params: {
      remainingArgs: readonly string[];
      logLevelIndex: number;
      consumed: number;
    }) => boolean;
  } = {},
): string[] {
  return normalizeRootOptionArgv(
    argv,
    consumeRootLogLevelToken,
    (remainingArgs, logLevelIndex, consumed) =>
      options.shouldPreserveLogLevel?.({ remainingArgs, logLevelIndex, consumed }),
  );
}

export function getFlagValue(argv: string[], name: string): string | null | undefined {
  const args = argv.slice(2);
  let value: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args.at(i);
    if (arg === undefined) {
      break;
    }
    if (arg === FLAG_TERMINATOR) {
      break;
    }
    if (arg === name) {
      const next = args[i + 1];
      if (!isValueToken(next)) {
        return null;
      }
      value = next;
      i += 1;
      continue;
    }
    if (arg.startsWith(`${name}=`)) {
      const assigned = arg.slice(name.length + 1);
      if (!assigned) {
        return null;
      }
      value = assigned;
    }
  }
  return value;
}

export function getVerboseFlag(argv: string[]): boolean {
  return hasFlag(argv, "--verbose") || hasFlag(argv, "--debug");
}

export function getPositiveIntFlagValue(argv: string[], name: string): number | null | undefined {
  const raw = getFlagValue(argv, name);
  if (raw === null || raw === undefined) {
    return raw;
  }
  // Keep absent distinct from present-but-invalid so route-first callers can
  // defer invalid input to Commander instead of silently applying defaults.
  return parseStrictPositiveInteger(raw) ?? null;
}

export function getCommandPathWithRootOptions(argv: string[], depth = 2): string[] {
  return getRootOptionAwareCommandPath(argv, depth);
}

export function getPrimaryCommand(argv: string[]): string | null {
  const [primary] = getCommandPathWithRootOptions(argv, 1);
  return primary ?? null;
}

export { getCommandPositionalsWithRootOptions } from "../infra/cli-root-options.js";

export function buildParseArgv(rawArgs: string[], programName = "openclaw"): string[] {
  const normalizedArgv =
    rawArgs[0] === programName || rawArgs[0]?.endsWith("openclaw") ? rawArgs.slice(1) : rawArgs;
  const looksLikeNode =
    normalizedArgv.length >= 2 &&
    (isNodeRuntime(normalizedArgv[0] ?? "") || isBunRuntime(normalizedArgv[0] ?? ""));
  if (looksLikeNode) {
    return normalizedArgv;
  }
  return ["node", programName, ...normalizedArgv];
}
