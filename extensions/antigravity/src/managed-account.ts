import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AgyCatalog } from "./catalog.js";
import type { AgyEnrollmentOwner } from "./managed-enrollment.js";

export type ManagedAgyAccount = {
  agentId: string;
  profile: string;
  models: AgyCatalog;
  fileTokenStorage?: true;
};

/** No ordinary HOME, environment, or other agent may supply this turn's account. */
export async function resolveManagedAgyAccount(
  owner: AgyEnrollmentOwner,
  identity: Parameters<AgyEnrollmentOwner["lookup"]>[0],
  assertCurrent?: () => void,
): Promise<ManagedAgyAccount> {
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
  return {
    agentId: identity.agentId,
    profile: committed.generation,
    models: committed.models,
    fileTokenStorage: committed.fileTokenStorage,
  };
}
