import { getRootOptionAwareCommandPath } from "openclaw/plugin-sdk/cli-argv";

export function isMemoryMachineOutput(params: { argv: readonly string[] }): boolean {
  const [, command] = getRootOptionAwareCommandPath(params.argv, 2);
  return ["list", "query", "search"].includes(command ?? "");
}
