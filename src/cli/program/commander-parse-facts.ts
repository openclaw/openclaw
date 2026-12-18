import type { Command, Option } from "commander";
import { getCommandHierarchy, getRootCommand } from "./command-tree.js";

const activeErrorCommandByRoot = new WeakMap<Command, Command>();
const lazyCommands = new WeakSet<Command>();

export function markCommanderLazyCommand(command: Command): void {
  lazyCommands.add(command);
}

export function findCommanderOptionToken(
  options: readonly Option[],
  token: string,
): { option: Option; attachedValue: boolean } | undefined {
  const equalsIndex = token.indexOf("=");
  const flag = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
  const exactOption = options.find(
    (candidate) =>
      (candidate.short === flag || candidate.long === flag) &&
      (equalsIndex === -1 || candidate.required || candidate.optional),
  );
  if (exactOption) {
    return { option: exactOption, attachedValue: equalsIndex !== -1 };
  }
  if (!token.startsWith("-") || token.startsWith("--") || token.length <= 2) {
    return undefined;
  }
  // Once a child claims a short group, preserve its unknown suffix for Commander.
  let claimedOption: Option | undefined;
  for (let index = 1; index < token.length; index += 1) {
    const option = options.find((candidate) => candidate.short === `-${token[index]}`);
    if (!option) {
      return claimedOption ? { option: claimedOption, attachedValue: true } : undefined;
    }
    claimedOption ??= option;
    if (option.required || option.optional || index === token.length - 1) {
      return { option, attachedValue: index < token.length - 1 };
    }
  }
  return undefined;
}

export function hasCommanderOptionToken(
  command: Command,
  argv: readonly string[],
  tokens: ReadonlySet<string>,
  kind: "flag" | "value",
): boolean {
  const hierarchy = getCommandHierarchy(command);
  const args = argv.slice(2);
  let commandIndex = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined || arg === "--") {
      break;
    }
    const nextCommand = hierarchy[commandIndex + 1];
    if (nextCommand && (arg === nextCommand.name() || nextCommand.aliases().includes(arg))) {
      commandIndex += 1;
      continue;
    }
    const matchedOption = findCommanderOptionToken(hierarchy[commandIndex]?.options ?? [], arg);
    if (matchedOption && matchedOption.option.required && !matchedOption.attachedValue) {
      const value = args[index + 1];
      if (kind === "value" && value && tokens.has(value)) {
        return true;
      }
      index += 1;
      continue;
    }
    if (kind === "flag" && tokens.has(arg.split("=")[0] ?? arg)) {
      return true;
    }
  }
  return false;
}

export function getCommanderCommandPath(command: Command): string[] {
  return getCommandHierarchy(command)
    .slice(1)
    .map((current) => current.name());
}

export function getCommanderSubcommandFact(
  command: Command,
  args: readonly string[],
): { kind: "defer" } | { kind: "unknown"; name: string } | undefined {
  const helpRequested = args.includes("-h") || args.includes("--help");
  if (helpRequested && lazyCommands.has(command)) {
    return { kind: "defer" };
  }
  const firstArgument = command.args[0];
  const matchesChild = command.commands.some(
    (child) => child.name() === firstArgument || child.aliases().includes(firstArgument ?? ""),
  );
  if (
    command.registeredArguments.length > 0 ||
    firstArgument === undefined ||
    firstArgument.startsWith("-") ||
    matchesChild
  ) {
    return undefined;
  }
  return command.commands.length > 0 ? { kind: "unknown", name: firstArgument } : undefined;
}

export function setCommanderErrorCommand(command: Command): () => void {
  const root = getRootCommand(command);
  const previous = activeErrorCommandByRoot.get(root);
  activeErrorCommandByRoot.set(root, command);
  return () => {
    if (previous) {
      activeErrorCommandByRoot.set(root, previous);
    } else {
      activeErrorCommandByRoot.delete(root);
    }
  };
}

export function getCommanderErrorCommandPath(program: Command): string[] | undefined {
  const command = activeErrorCommandByRoot.get(getRootCommand(program));
  return command ? getCommanderCommandPath(command) : undefined;
}

export function getCommanderErrorCommandNames(program: Command): string[] | undefined {
  const command = activeErrorCommandByRoot.get(getRootCommand(program));
  return command && getCommanderCommandPath(command).length
    ? command
        .createHelp()
        .visibleCommands(command)
        .flatMap((child) => child.aliases().concat(child.name()))
    : undefined;
}
