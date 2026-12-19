import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";

export function assertMigratedPlacement(placement: { executionMode?: string | null }): void {
  if (placement.executionMode !== "remote-exec") {
    const message =
      "This session's worker placement was created by an older OpenClaw version. Run `openclaw doctor --fix` to migrate it, then retry.";
    throw new AgentHarnessPreflightError(message, { userMessage: message });
  }
}
