import { buildNodeShellCommand } from "../infra/node-shell.js";

export function buildCronCommandShellArgv(command: string, platform: string): string[] {
  return platform === "win32" ? buildNodeShellCommand(command, platform) : ["sh", "-lc", command];
}
