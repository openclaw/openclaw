import { resolveCliArgvInvocation } from "./argv-invocation.js";
import { getCommandPathWithRootOptions } from "./argv.js";
import { isForegroundGatewayRunArgv } from "./gateway-run-argv.js";

const INTERACTIVE_TTY_COMMANDS = new Set(["tui", "terminal", "chat"]);

export function isForegroundGmailRunArgv(argv: string[]): boolean {
  return getCommandPathWithRootOptions(argv, 3).join(" ") === "webhooks gmail run";
}

export function isNativeHookRelayArgv(argv: string[]): boolean {
  const { commandPath } = resolveCliArgvInvocation(argv);
  return commandPath[0] === "hooks" && commandPath[1] === "relay";
}

export function shouldKeepNativeHookRelayInProcess(
  argv: string[],
  platform: NodeJS.Platform,
): boolean {
  return platform !== "win32" && isNativeHookRelayArgv(argv);
}

export function isTerminalInteractiveRespawnArgv(argv: string[]): boolean {
  const invocation = resolveCliArgvInvocation(argv);
  if (invocation.hasHelpOrVersion) {
    return false;
  }
  return invocation.primary === null || INTERACTIVE_TTY_COMMANDS.has(invocation.primary);
}

export function shouldSkipStartupEnvironmentRespawnForArgv(
  argv: string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const invocation = resolveCliArgvInvocation(argv);
  return (
    invocation.hasHelpOrVersion ||
    isForegroundGmailRunArgv(argv) ||
    shouldKeepNativeHookRelayInProcess(argv, platform) ||
    (invocation.primary === "gateway" && isForegroundGatewayRunArgv(argv))
  );
}
