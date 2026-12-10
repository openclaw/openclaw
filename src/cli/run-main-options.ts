import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { Command as CommanderCommand, Option as CommanderOption } from "commander";
import { FLAG_TERMINATOR, isValueToken } from "../infra/cli-root-options.js";
import { normalizeRootNoColorArgv } from "./argv.js";

export function isCommanderParseExit(error: unknown): error is { exitCode: number } {
  const candidate = asOptionalObjectRecord(error);
  return (
    typeof candidate?.exitCode === "number" &&
    Number.isInteger(candidate.exitCode) &&
    typeof candidate.code === "string" &&
    candidate.code.startsWith("commander.")
  );
}

function findCommandOption(command: CommanderCommand, token: string): CommanderOption | undefined {
  const equalsIndex = token.indexOf("=");
  const flag = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
  return command.options.find((option) => option.long === flag || option.short === flag);
}

export function findSubcommand(
  command: CommanderCommand,
  name: string,
): CommanderCommand | undefined {
  return command.commands.find(
    (subcommand) => subcommand.name() === name || subcommand.aliases().includes(name),
  );
}

export function resolveRootOptionRole(
  program: CommanderCommand,
  remainingArgs: readonly string[],
  optionIndex: number,
): "root" | "command" | "value" {
  let command = program;
  let pendingValue = false;
  for (let index = 0; index < optionIndex; index += 1) {
    const arg = remainingArgs[index];
    if (!arg || arg === FLAG_TERMINATOR) {
      return "root";
    }
    if (pendingValue) {
      pendingValue = false;
      continue;
    }
    if (arg.startsWith("-")) {
      const option = findCommandOption(command, arg);
      if (!option && index === optionIndex - 1 && !arg.includes("=")) {
        // Unknown option surfaces may allow arbitrary flags; keep the value-safe behavior there.
        return "value";
      }
      pendingValue =
        option !== undefined &&
        !arg.includes("=") &&
        (option.required || (option.optional && isValueToken(remainingArgs[index + 1])));
      continue;
    }
    command = findSubcommand(command, arg) ?? command;
  }
  if (pendingValue) {
    return "value";
  }

  const arg = remainingArgs[optionIndex];
  return command !== program && arg !== undefined && findCommandOption(command, arg) !== undefined
    ? "command"
    : "root";
}

export async function isOfflineSetupExplanation({
  primary,
  argv,
}: {
  primary: string | null;
  argv: string[];
}): Promise<boolean> {
  if (primary !== "setup") {
    return false;
  }
  const args = argv.slice(2);
  const positions = args.flatMap((arg, i) =>
    arg === "--explain-error" || arg.startsWith("--explain-error=") ? [i] : [],
  );
  if (positions.length === 0) {
    return false;
  }
  const { Command } = await import("commander");
  const { registerSetupCommand } = await import("./program/register.setup.js");
  const program = new Command();
  registerSetupCommand(program);
  return positions.some((i) => resolveRootOptionRole(program, args, i) === "command");
}

export function normalizeRootNoColorArgvForProgram(
  argv: string[],
  program: CommanderCommand,
): string[] {
  return normalizeRootNoColorArgv(argv, {
    shouldPreserveNoColor: ({ remainingArgs, noColorIndex }) =>
      resolveRootOptionRole(program, remainingArgs, noColorIndex) === "value",
  });
}
