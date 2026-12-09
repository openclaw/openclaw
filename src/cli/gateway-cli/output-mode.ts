import { hasFlag } from "../argv.js";
import { resolveGatewayCommandPath } from "../gateway-run-argv.js";

export function isGatewayMachineOutput(argv: readonly string[]): boolean {
  const args = [...argv];
  if (hasFlag(args, "--require-ready") && resolveGatewayCommandPath(args)?.[1] === "status") {
    return true;
  }
  const [, command, action] = resolveGatewayCommandPath(args, 3) ?? [];
  return command === "restart-handoff" && (action === "capabilities" || action === "consume");
}
