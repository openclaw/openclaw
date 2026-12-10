import type { OpenClawConfig } from "../types.openclaw.js";
import { resolveAgentMainSessionKey } from "./main-session.js";
import { resolveSessionStorePathCore } from "./paths.js";
import { readSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import { SessionWorkStartError } from "./session-work-start.js";
import { recoverOrphanedAgentInitializationInWorker } from "./template-initialization-recovery.js";
import { isRecoverableOrphanedTemplateInitialization } from "./template-initialization-state.js";
import type { InternalSessionEntry } from "./types.js";

/** The canonical Template admission, not an arbitrary session, owns agent readiness. */
export function assertAgentInitializationComplete(
  entry: InternalSessionEntry | undefined,
  agentId?: string,
): void {
  if (
    entry?.initializationPending &&
    entry.templateInitialization &&
    !(agentId && isRecoverableOrphanedTemplateInitialization(entry, agentId))
  ) {
    throw new SessionWorkStartError(
      "initialization_pending",
      "This agent's Template setup is still initializing. Retry setup before starting a conversation.",
      true,
    );
  }
}

export async function assertAgentInitializationCompleteInWorker(
  cfg: OpenClawConfig,
  agentId: string,
  assertCurrent: () => void = () => {},
): Promise<void> {
  const sessionKey = resolveAgentMainSessionKey({ cfg, agentId });
  const entry = await readSessionEntryReadOnlyInWorker(
    {
      agentId,
      sessionKey,
      storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
    },
    assertCurrent,
  );
  assertCurrent();
  // A pending row from a previous Gateway process has no continuation left. The
  // recovery clears it under the same writer custody, then admission continues.
  const recovered =
    entry && isRecoverableOrphanedTemplateInitialization(entry, agentId)
      ? await recoverOrphanedAgentInitializationInWorker(cfg, agentId, assertCurrent)
      : entry;
  assertCurrent();
  assertAgentInitializationComplete(recovered ?? entry, agentId);
}
