import { formatRecoveryCommand } from "./command-format.js";
import { getCliFailureContext } from "./failure-context.js";

export function formatGatewayRecoveryCommand(
  command: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return formatRecoveryCommand(command, {
    OPENCLAW_PROFILE: getCliFailureContext()?.explicitProfile ?? undefined,
    OPENCLAW_CONTAINER_HINT: env.OPENCLAW_CONTAINER_HINT,
  });
}
