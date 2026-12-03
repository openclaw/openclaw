import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AgyEnrollmentOwner } from "./managed-enrollment.js";

/** No ordinary HOME, environment, or other agent may supply this turn's account. */
export async function resolveManagedAgyAccount(
  owner: AgyEnrollmentOwner,
  identity: Parameters<AgyEnrollmentOwner["lookup"]>[0],
  assertCurrent?: () => void,
) {
  const committed = await owner.lookup(identity, assertCurrent);
  if (!committed) {
    throw new AgentHarnessPreflightError(
      "No managed Antigravity account enrollment is available.",
      {
        userMessage:
          "This agent has no verified managed Antigravity sign-in. Choose its Google Antigravity connection in Models, or use another runtime.",
      },
    );
  }
  return { agentId: identity.agentId, profile: committed.generation, models: committed.models };
}

export type ManagedAgyAccount = Awaited<ReturnType<typeof resolveManagedAgyAccount>>;
