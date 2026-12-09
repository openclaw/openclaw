import { resolveCliArgvInvocation } from "../argv-invocation.js";
import { isPollReadyCommand } from "../daemon-cli/poll-ready-options.js";
import { resolveGatewayCommandPath } from "../gateway-run-argv.js";

export function isGatewayMachineOutput(argv: readonly string[]): boolean {
  const args = [...argv];
  if (isPollReadyCommand(resolveCliArgvInvocation(args).commandPath, args)) {
    return true;
  }
  const [, command, action] = resolveGatewayCommandPath(args, 3) ?? [];
  return command === "restart-handoff" && (action === "capabilities" || action === "consume");
}
