import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-handoff.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logWarn } from "../logger.js";
import { chatRef } from "../sessions/chat-ref.js";
import { isOwedRecorded } from "../sessions/owed.js";
import { isCronSessionKey } from "../sessions/session-key-utils.js";
import { waitForAgentDatabasePreparation } from "../state/agent-database-preparation-context.js";
import { resolveAgentConfig } from "./agent-scope-config.js";
import {
  execResultId,
  isNotifyOnExitWithdrawn,
  markProcessAwaitedByYield,
  type ProcessSession,
} from "./bash-process-registry.js";
import {
  isUnfinishedLookup,
  keepForNextStart,
  QueuesFullTooLongError,
  settleBeforeShutdown,
  watchNotifyOnExitWithdrawal,
} from "./bash-tools.exec-notify.js";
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
  const areNotificationsEnabled = () => {
    const cfg = getRuntimeConfigSnapshot();
    return (
      cfg !== null &&
      (resolveAgentConfig(cfg, agentId)?.tools?.exec?.notifyOnExit ??
        cfg.tools?.exec?.notifyOnExit) !== false
    );
  };
  const assertNotificationsEnabled = () => {
    if (!areNotificationsEnabled()) {
      throw new Error("Automatic exec completion notifications are disabled");
    }
  };
  try {
    assertNotificationsEnabled();
    if (session.exited) {
      await waitForAgentDatabasePreparation(agentId);
    }
    const readChat = async () => {
      const target = await withoutGatewayToolCallerIdentity(() =>
        captureSessionEventTargetForHost(agentId, sessionKey, {
          assertCurrent: assertNotificationsEnabled,
        }),
      );
      const entry = await readSessionEntryReadOnlyInWorker(
        { agentId, sessionKey, storePath: target.storePath },
        assertNotificationsEnabled,
      );
      return { target, entry, saved: false };
    };
    const readChatOfEndedCommand = () => {
      const withdrawn = watchNotifyOnExitWithdrawal(session);
      return settleBeforeShutdown(
        async () => {
          withdrawn.throwIfAborted();
          const { target, entry } = await readChat();
          const { storePath } = target;
          // The last Gateway can save the result and stop before it settles the process record.
          const saved =
            entry !== undefined &&
            entry.archivedAt === undefined &&
            !entry.incognito &&
            storePath !== undefined &&
            (await isOwedRecorded({
              id: execResultId(session),
              to: chatRef({ agentId, storePath, sessionKey: target.sessionKey ?? sessionKey }),
            }));
          return { target, entry, saved };
        },
        withdrawn,
        (session.resultRetryLimit ??= {}),
      ).finally(() => {
        session.notifyOnExitRemoval = undefined;
      });
    };
    // Startup must not wait for a full queue: a running command looks its chat up again at exit.
    const { target, entry, saved } = await (session.exited || session.finalizing
      ? readChatOfEndedCommand()
      : readChat());
    if (!entry || entry.archivedAt !== undefined || entry.incognito) {
      session.notifyOnExit = false;
      return;
    }
    if (saved) {
      session.resultAlreadySaved = true;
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
  } catch (error) {
    session.notifyOnExit = false;
    if (
      (session.exited || session.finalizing) &&
      !isNotifyOnExitWithdrawn(session) &&
      areNotificationsEnabled()
    ) {
      const tooLong = error instanceof QueuesFullTooLongError;
      const unfinished = isUnfinishedLookup(error);
      if (tooLong || unfinished) {
        session.notifyOnNextStart = true;
      }
      // Its record holds a service's result. For an ordinary command, only the end is unknown.
      if (tooLong && session.independentService) {
        keepForNextStart({ id: execResultId(session), to: { agentId, sessionKey } }, error);
      } else if (!unfinished) {
        logWarn(`exec: completion ${session.id} was not delivered (${formatErrorMessage(error)}).`);
      }
    }
  }
}
