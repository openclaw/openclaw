import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-handoff.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { isCronSessionKey, isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { waitForAgentDatabasePreparation } from "../state/agent-database-preparation-context.js";
import { resolveAgentConfig } from "./agent-scope-config.js";
import type { ProcessSession } from "./bash-process-registry.js";
import {
  isSubagentEnvelopeSession,
  isVisibleSpawnedSession,
} from "./subagents/spawn/subagent-capabilities.js";
import { withoutGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

/** Adoption captures the chat with no caller; the exit wakes it as the process's saved requester. */
export async function prepareAdoptedDurableProcessNotification(
  session: ProcessSession,
): Promise<void> {
  // Pre-custody records cannot prove who requested their next turn. Keep the result visible,
  // but require a new request instead of borrowing the current session principal.
  session.operatorSource ??= { kind: "unavailable", reason: "no-source" };
  session.notifySessionTarget = undefined;
  const { agentId, sessionKey } = session;
  if (
    !session.notifyOnExit ||
    session.cancellationRequested ||
    !agentId ||
    !sessionKey ||
    isCronSessionKey(sessionKey) ||
    isSubagentSessionKey(sessionKey)
  ) {
    session.notifyOnExit = false;
    return;
  }
  const assertNotificationsEnabled = () => {
    const cfg = getRuntimeConfigSnapshot();
    if (
      !cfg ||
      (resolveAgentConfig(cfg, agentId)?.tools?.exec?.notifyOnExit ??
        cfg.tools?.exec?.notifyOnExit) === false
    ) {
      throw new Error("Automatic exec completion notifications are disabled");
    }
  };
  try {
    assertNotificationsEnabled();
    if (session.exited) {
      // Adoption never waits; an armed exit needs the chat's writer before storing its result.
      await waitForAgentDatabasePreparation(agentId);
    }
    const target = await withoutGatewayToolCallerIdentity(() =>
      captureSessionEventTargetForHost(agentId, sessionKey, {
        assertCurrent: assertNotificationsEnabled,
      }),
    );
    const entry = await readSessionEntryReadOnlyInWorker(
      { agentId, sessionKey, storePath: target.storePath },
      assertNotificationsEnabled,
    );
    if (
      !entry ||
      entry.archivedAt !== undefined ||
      entry.incognito ||
      (isSubagentEnvelopeSession(sessionKey, { entry }) &&
        !isVisibleSpawnedSession(sessionKey, { entry }))
    ) {
      session.notifyOnExit = false;
      return;
    }
    // The chat key follows transcript successors; admission prepares current authority.
    session.notifySessionTarget = target;
  } catch {
    session.notifyOnExit = false;
  }
}
