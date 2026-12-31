import { onYieldWaitReleased, type ProcessSession } from "../../agents/bash-process-registry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import type { ReplyPayload } from "../reply-payload.js";
import type { FollowupRun } from "./queue/types.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";

type HeldReply = {
  command: ProcessSession;
  settle: (answer?: ReplyPayload) => Promise<boolean>;
};

const heldReplies = new Map<string, HeldReply>();

/** Keeps the request of a yielded run open until its one command is answered or released. */
export function holdReplyForCommand(runId: string, command: ProcessSession, source: FollowupRun) {
  const disposition = source.queuedFollowupReplyDisposition;
  const settle =
    disposition?.kind === "deliver" ? disposition.deliver.onCommandWait?.() : undefined;
  if (!settle) {
    return;
  }
  const releaseCallbacks = source[replyCallbackCustody]?.retain();
  heldReplies.set(runId, { command, settle });
  onYieldWaitReleased(command, () => {
    const unanswered = heldReplies.delete(runId);
    void (async () => unanswered && (await settle()))()
      .catch((error: unknown) =>
        defaultRuntime.error?.(`command wait release: ${formatErrorMessage(error)}`),
      )
      .finally(() => releaseCallbacks?.());
  });
}

/** Gives the answer to the request that waits for the run's command. False: use the usual route. */
export async function answerHeldReply(runId: string, answer: ReplyPayload): Promise<boolean> {
  const held = heldReplies.get(runId);
  // A later turn that yields for the same command makes the answer ambiguous.
  if (held?.command.yieldWaiterRunId !== runId) {
    return false;
  }
  const kept = await held.settle(answer).catch((error: unknown) => {
    defaultRuntime.error?.(`command wait answer: ${formatErrorMessage(error)}`);
    return false;
  });
  return kept && heldReplies.delete(runId);
}
