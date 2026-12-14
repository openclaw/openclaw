import { forgetAcpTurnApprovalGrants } from "../turn-approvals.js";
import { AcpSessionManager } from "./manager.core.js";
import { disposeAcpSessionManagerInstance } from "./manager.lifecycle.js";

export { AcpSessionManager } from "./manager.core.js";
export type {
  AcpCloseSessionInput,
  AcpCloseSessionResult,
  AcpInitializeSessionInput,
  AcpManagerObservabilitySnapshot,
  AcpRunTurnInput,
  AcpSessionResolution,
  AcpSessionRuntimeOptions,
  AcpSessionStatus,
  AcpStartupIdentityReconcileResult,
} from "./manager.types.js";

let ACP_SESSION_MANAGER_SINGLETON: AcpSessionManager | null = null;

export function getAcpSessionManager(): AcpSessionManager {
  if (!ACP_SESSION_MANAGER_SINGLETON) {
    ACP_SESSION_MANAGER_SINGLETON = new AcpSessionManager();
  }
  return ACP_SESSION_MANAGER_SINGLETON;
}

export async function disposeAcpSessionManager(reason: string): Promise<void> {
  forgetAcpTurnApprovalGrants();
  const manager = ACP_SESSION_MANAGER_SINGLETON;
  if (!manager) {
    return;
  }
  try {
    await disposeAcpSessionManagerInstance(manager, reason);
  } finally {
    if (ACP_SESSION_MANAGER_SINGLETON === manager) {
      ACP_SESSION_MANAGER_SINGLETON = null;
    }
  }
}

export const testing = {
  resetAcpSessionManagerForTests() {
    ACP_SESSION_MANAGER_SINGLETON = null;
  },
  setAcpSessionManagerForTests(manager: unknown) {
    ACP_SESSION_MANAGER_SINGLETON = manager as AcpSessionManager | null;
  },
};
