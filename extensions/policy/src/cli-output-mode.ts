import { getRootOptionAwareCommandPath } from "openclaw/plugin-sdk/cli-argv";

function isPolicyMachineOutput(params: { argv: readonly string[]; stdoutIsTTY: boolean }): boolean {
  const [, command] = getRootOptionAwareCommandPath(params.argv, 2);
  return ["check", "compare", "watch"].includes(command ?? "") && !params.stdoutIsTTY;
}

export const POLICY_CLI_DESCRIPTOR = {
  name: "policy",
  description: "Check policy requirements and emit audit evidence",
  hasSubcommands: true,
  machineOutput: isPolicyMachineOutput,
} as const;
