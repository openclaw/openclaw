import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-handoff.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { WorkTurnedOffError } from "../infra/operator-authority-error.js";
import { isCronSessionKey } from "../sessions/session-key-utils.js";
import { waitForAgentDatabasePreparation } from "../state/agent-database-preparation-context.js";
import { resolveAgentConfig } from "./agent-scope-config.js";
import { markProcessAwaitedByYield, type ProcessSession } from "./bash-process-registry.js";
import {
  isSubagentEnvelopeSession,
  isVisibleSpawnedSession,
} from "./subagents/spawn/subagent-capabilities.js";
import { withoutGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

export async function prepareAdoptedDurableProcessNotification(
  session: ProcessSession,
): Promise<void> {
  session.operatorSource ??= { kind: "unavailable", reason: "no-source" };
  session.notifySessionTarget = undefined;
  const { agentId, sessionKey } = session;
  if (
    !session.notifyOnExit ||
    session.cancellationRequested ||
    !agentId ||
    !sessionKey ||
    isCronSessionKey(sessionKey)
  ) {
    session.notifyOnExit = false;
    return;
  }
  const assertNotificationsEnabled = () => {
    if (session.mcpTask) {
      return;
    }
    const cfg = getRuntimeConfigSnapshot();
    if (
      !cfg ||
      (resolveAgentConfig(cfg, agentId)?.tools?.exec?.notifyOnExit ??
        cfg.tools?.exec?.notifyOnExit) === false
    ) {
      throw new WorkTurnedOffError("Automatic exec completion notifications are disabled");
    }
  };
  try {
    assertNotificationsEnabled();
    if (session.exited) {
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
    if (!entry || entry.archivedAt !== undefined || entry.incognito) {
      session.notifyOnExit = false;
      return;
    }
    if (
      session.resumesYieldedRun === undefined &&
      isSubagentEnvelopeSession(sessionKey, { entry }) &&
      !isVisibleSpawnedSession(sessionKey, { entry })
    ) {
      const { getLatestLiveSubagentRunByChildSessionKey } =
        await import("./subagents/registry/subagent-registry-read.js");
      const run = getLatestLiveSubagentRunByChildSessionKey(sessionKey, undefined, agentId);
      if (run?.pauseReason !== "sessions_yield" || run.killIntent || run.killReconciliation) {
        session.notifyOnExit = false;
        return;
      }
      if (session.resumesYieldedRun === undefined) {
        await markProcessAwaitedByYield(session, run.runId);
      }
    }
    session.notifySessionTarget = target;
  } catch {
    session.notifyOnExit = false;
  }
}
