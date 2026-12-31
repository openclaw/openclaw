import { formatRecoveryCommand } from "./command-format.js";
import { getCliFailureContext } from "./failure-context.js";

export function formatGatewayRecoveryCommand(command: string): string {
  const profile = getCliFailureContext()?.explicitProfile;
  if (profile) {
    return formatRecoveryCommand(command, { OPENCLAW_PROFILE: profile });
  }
  return formatRecoveryCommand(command, {
    OPENCLAW_CONTAINER_HINT: process.env.OPENCLAW_CONTAINER_HINT,
  });
}
