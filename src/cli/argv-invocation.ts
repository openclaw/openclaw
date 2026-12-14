import { consumeRootOptionToken, FLAG_TERMINATOR } from "../infra/cli-root-options.js";
import {
  getCommandPathWithRootOptions,
  getPrimaryCommand,
  isRootHelpInvocation,
  isRootVersionInvocation,
} from "./argv.js";
import { resolveGatewayCommandPath } from "./gateway-run-argv.js";
import { resolveCliParentCommandPath } from "./parent-command-path.js";
import { CORE_CLI_COMMAND_DESCRIPTORS } from "./program/core-command-descriptors.js";
import { SUB_CLI_COMMAND_METADATA } from "./program/subcli-command-metadata.js";

const HELP_FLAGS = new Set(["-h", "--help"]);

const ROOT_COMMAND_DESCRIPTORS = [...CORE_CLI_COMMAND_DESCRIPTORS, ...SUB_CLI_COMMAND_METADATA];
const KNOWN_ROOT_COMMANDS: ReadonlySet<string> = new Set(
  ROOT_COMMAND_DESCRIPTORS.map((descriptor) => descriptor.name),
);
const ROOT_COMMANDS_WITH_SUBCOMMANDS: ReadonlySet<string> = new Set(
  ROOT_COMMAND_DESCRIPTORS.filter((descriptor) => descriptor.hasSubcommands).map(
    (descriptor) => descriptor.name,
  ),
);

export function isHelpOrVersionInvocation(argv: string[]): boolean {
  if (isRootVersionInvocation(argv)) {
    return true;
  }

  const args = argv.slice(2);
  let sawCommandOption = false;
  let literal = false;
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) {
      break;
    }
    if (!literal && arg === FLAG_TERMINATOR) {
      literal = true;
      continue;
    }
    // Command option roles are not registered yet; keep possible help flags visible.
    const rootConsumed = literal ? 0 : consumeRootOptionToken(args, i);
    if (rootConsumed > 0) {
      i += rootConsumed - 1;
      continue;
    }
    if (!literal && HELP_FLAGS.has(arg)) {
      return true;
    }
    if (!literal && arg.startsWith("-")) {
      sawCommandOption = true;
      continue;
    }
    positionals.push(arg);
    if (arg !== "help") {
      continue;
    }
    if (sawCommandOption) {
      return false;
    }
    if (positionals.length === 1) {
      return true;
    }
    const [primary] = positionals;
    // Positional `help` may be a command argument for known leaf commands.
    // Unknown roots stay help-compatible because plugins may register namespaces later.
    if (!primary || !KNOWN_ROOT_COMMANDS.has(primary)) {
      return true;
    }
    if (positionals.length === 2 && ROOT_COMMANDS_WITH_SUBCOMMANDS.has(primary)) {
      return true;
    }
    return false;
  }
  return false;
}

function scanHelpNormalizationArgv(argv: string[]) {
  const positionals: { value: string; index: number }[] = [];
  const rootOptions: string[] = [];
  let helpFlagIndex: number | null = null;
  let literal = false;

  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) {
      break;
    }
    if (!literal && arg === FLAG_TERMINATOR) {
      literal = true;
      continue;
    }
    const consumed = literal ? 0 : consumeRootOptionToken(argv, index);
    if (consumed > 0) {
      rootOptions.push(...argv.slice(index, index + consumed));
      index += consumed - 1;
      continue;
    }
    if (!literal && HELP_FLAGS.has(arg)) {
      helpFlagIndex = index;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false as const };
    }
    positionals.push({ value: arg, index });
  }

  return { ok: true as const, positionals, rootOptions, helpFlagIndex };
}

export function normalizeGeneratedHelpCommandArgv(argv: string[]): string[] {
  const scan = scanHelpNormalizationArgv(argv);
  if (!scan.ok) {
    return argv;
  }
  const { positionals, rootOptions, helpFlagIndex } = scan;
  const [primary, secondary, target] = positionals;
  if (
    !primary ||
    secondary?.value !== "help" ||
    (KNOWN_ROOT_COMMANDS.has(primary.value) && !ROOT_COMMANDS_WITH_SUBCOMMANDS.has(primary.value))
  ) {
    return argv;
  }

  if (positionals.length === 2 && helpFlagIndex === secondary.index + 1) {
    return argv.toSpliced(helpFlagIndex, 1);
  }

  if (
    !target ||
    positionals.length !== 3 ||
    (helpFlagIndex !== null && helpFlagIndex !== target.index + 1)
  ) {
    return argv;
  }
  const [runtimePath, entryPath] = argv;
  if (runtimePath === undefined || entryPath === undefined) {
    return argv;
  }

  return [runtimePath, entryPath, ...rootOptions, primary.value, target.value, "--help"];
}

export function normalizeRootHelpTargetArgv(argv: string[]): string[] {
  const scan = scanHelpNormalizationArgv(argv);
  if (!scan.ok) {
    return argv;
  }
  const { positionals, rootOptions, helpFlagIndex } = scan;

  const [help, target] = positionals;
  // The --help flag must trail the LAST positional so nested targets like
  // `help plugins list --help` still normalize (target is only the first one).
  const lastPositional = positionals.at(-1);
  if (
    help?.value !== "help" ||
    !target ||
    !lastPositional ||
    (helpFlagIndex !== null && helpFlagIndex !== lastPositional.index + 1)
  ) {
    return argv;
  }
  const [runtimePath, entryPath] = argv;
  if (runtimePath === undefined || entryPath === undefined) {
    return argv;
  }

  const targetPath = positionals.slice(1).map((positional) => positional.value);
  return [runtimePath, entryPath, ...rootOptions, ...targetPath, "--help"];
}

export function resolveCliArgvInvocation(argv: string[]): {
  argv: string[];
  commandPath: string[];
  primary: string | null;
  hasHelpOrVersion: boolean;
  isRootHelpInvocation: boolean;
} {
  return {
    argv,
    commandPath:
      resolveGatewayCommandPath(argv) ??
      resolveCliParentCommandPath(argv) ??
      getCommandPathWithRootOptions(argv, 2),
    primary: getPrimaryCommand(argv),
    hasHelpOrVersion: isHelpOrVersionInvocation(argv),
    isRootHelpInvocation: isRootHelpInvocation(argv),
  };
}

export function isRemoteAgentDispatchInvocation(
  invocation: ReturnType<typeof resolveCliArgvInvocation>,
): boolean {
  return invocation.primary === "agent" && !invocation.argv.includes("--local");
}
