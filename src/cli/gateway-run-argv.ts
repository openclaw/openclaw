// Fast-path argv parser for `openclaw gateway ...` without full Commander registration.
import { GATEWAY_RUN_BOOLEAN_FLAGS, GATEWAY_RUN_VALUE_FLAGS } from "../../gateway-run-argv.mjs";
import {
  WINDOWS_TASK_SUPERVISOR_CHILD_FLAG,
  WINDOWS_TASK_SUPERVISOR_FLAG,
} from "../daemon/windows-task-supervisor-contract.js";
import {
  FLAG_TERMINATOR,
  consumeKnownOptionToken,
  consumeRootCommandOptionToken,
  getCommandArgsWithRootOptions,
  getCommandPositionalsWithRootOptions,
  isValueToken,
} from "../infra/cli-root-options.js";

export { isForegroundGatewayRunArgv } from "../../gateway-run-argv.mjs";

export function consumeGatewayRunOptionToken(args: ReadonlyArray<string>, index: number): number {
  return consumeKnownOptionToken(args, index, GATEWAY_RUN_BOOLEAN_FLAGS, GATEWAY_RUN_VALUE_FLAGS);
}

export function withoutGatewayRunReset(args: ReadonlyArray<string>): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === FLAG_TERMINATOR) {
      kept.push(...args.slice(index));
      break;
    }
    if (arg === "--reset") {
      continue;
    }
    const consumed =
      consumeRootCommandOptionToken(args, index) ||
      consumeKnownOptionToken(
        args,
        index,
        GATEWAY_RUN_BOOLEAN_FLAGS,
        GATEWAY_RUN_VALUE_FLAGS,
        "command-path",
      ) ||
      1;
    kept.push(...args.slice(index, index + consumed));
    index += consumed - 1;
  }
  return kept;
}

export function consumeGatewayFastPathRootOptionToken(
  args: ReadonlyArray<string>,
  index: number,
): number {
  const arg = args[index];
  if (!arg || arg === "--") {
    return 0;
  }
  if (arg === "--no-color") {
    return 1;
  }
  if (arg.startsWith("--profile=")) {
    return arg.slice("--profile=".length).trim() ? 1 : 0;
  }
  if (arg === "--profile") {
    return isValueToken(args[index + 1]) ? 2 : 0;
  }
  return 0;
}

export function resolveGatewayCommandPath(argv: string[], depth = 2): string[] | null {
  const positionals = getCommandPositionalsWithRootOptions(argv, {
    commandPath: ["gateway"],
    // Internal supervisor flags still participate in Gateway invocation parsing.
    booleanFlags: [...GATEWAY_RUN_BOOLEAN_FLAGS, WINDOWS_TASK_SUPERVISOR_FLAG],
    valueFlags: [...GATEWAY_RUN_VALUE_FLAGS, WINDOWS_TASK_SUPERVISOR_CHILD_FLAG],
    maxPositionals: depth - 1,
    mode: "command-path",
  });
  return positionals ? ["gateway", ...positionals] : null;
}

export function isGatewayRunInvocationArgv(argv: string[]): boolean {
  const commandPath = resolveGatewayCommandPath(argv);
  return (
    commandPath?.length === 1 ||
    (commandPath?.length === 2 && commandPath[0] === "gateway" && commandPath[1] === "run")
  );
}

export function resolveGatewayRunPreBootstrapOptions(
  argv: string[],
): { force: boolean; reset: boolean; taskSupervisor?: true } | null {
  const args = getCommandArgsWithRootOptions(argv, {
    commandPath: ["gateway"],
    mode: "command-path",
  });
  if (!args) {
    return null;
  }
  let force = false;
  let reset = false;
  let taskSupervisor = false;
  let sawRun = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg || arg === "--") {
      break;
    }
    if (!sawRun && arg === "run") {
      sawRun = true;
      continue;
    }
    const consumed =
      consumeRootCommandOptionToken(args, index) ||
      consumeGatewayRunOptionToken(args, index) ||
      // Required values can look like flags; consume them before considering destructive options.
      (arg && GATEWAY_RUN_VALUE_FLAGS.has(arg) && args[index + 1] !== undefined ? 2 : 0);
    if (consumed > 0) {
      if (arg === "--force") {
        force = true;
      } else if (arg === "--reset") {
        reset = true;
      }
      index += consumed - 1;
      continue;
    }
    if (arg === WINDOWS_TASK_SUPERVISOR_FLAG) {
      taskSupervisor = true;
      continue;
    }
    if (!arg.startsWith("-")) {
      return null;
    }
  }

  return taskSupervisor ? { force, reset, taskSupervisor: true } : { force, reset };
}
