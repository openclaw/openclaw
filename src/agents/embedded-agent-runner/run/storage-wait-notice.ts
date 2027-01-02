import { isDiskFull, type StorageWait } from "../../../config/sessions/storage-wait.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { isInternalMessageChannel } from "../../../utils/message-channel.js";
import { log } from "../logger.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const DISK_FULL_WAIT_NOTICE =
  "The disk is full, so OpenClaw is waiting to save this conversation. Free up space on the computer running OpenClaw, and the reply continues by itself.";

type NoticeTarget = Pick<
  EmbeddedRunAttemptParams,
  "runId" | "sessionKey" | "onAgentEvent" | "messageChannel" | "messageProvider" | "replyOperation"
>;

export function createStorageWait(
  attempt: NoticeTarget,
  signals: Array<AbortSignal | undefined>,
): StorageWait {
  const signal = AbortSignal.any(signals.filter((candidate) => candidate !== undefined));
  let reported = false;
  let ownedWait: { close(): void } | undefined;
  return {
    signal,
    onDone: () => {
      ownedWait?.close();
      ownedWait = undefined;
    },
    onWait: (error) => {
      ownedWait ??= attempt.replyOperation?.watchdog.beginWait({
        kind: "runtime_owned",
        releaseStartsSemanticWindow: true,
        isCurrent: () => !signal.aborted,
      });
      if (!reported && isDiskFull(error)) {
        reported = true;
        void reportDiskFullWait(attempt);
      }
    },
  };
}

async function reportDiskFullWait(attempt: NoticeTarget): Promise<void> {
  const session = attempt.sessionKey ? { sessionKey: attempt.sessionKey } : {};
  emitAgentEvent({
    runId: attempt.runId,
    stream: "notice",
    data: { phase: "warning", message: DISK_FULL_WAIT_NOTICE },
    ...session,
  });
  if (isInternalMessageChannel(attempt.messageChannel ?? attempt.messageProvider)) {
    return;
  }
  try {
    await attempt.onAgentEvent?.({
      stream: "compaction",
      data: { phase: "notice", messages: [DISK_FULL_WAIT_NOTICE] },
      ...session,
    });
  } catch (error) {
    log.warn(`Disk full notice was not delivered: ${formatErrorMessage(error)}`);
  }
}
