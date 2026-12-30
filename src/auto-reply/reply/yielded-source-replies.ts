import { isConfirmedRequestedStop } from "../../agents/bash-process-control.js";
import { onYieldWaitReleased, type ProcessSession } from "../../agents/bash-process-registry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { readExecRequestOwners } from "../../infra/exec-request-context.js";
import { defaultRuntime } from "../../runtime.js";
import type {
  QueuedFollowupReplyBatch,
  QueuedFollowupReplyDelivery,
} from "../get-reply-options.types.js";
import type { ReplyPayload } from "../reply-payload.js";
import { runOutsideAdmittedTurnScopes } from "./queue/drain-admission-scope.js";

export type YieldedSourceReply = {
  /** Settles the request once. False means that it took no payload. */
  settle: (
    payloads: ReplyPayload[],
    completion: QueuedFollowupReplyBatch["completion"],
  ) => Promise<boolean>;
  /** A later yield takes over, so the first commands no longer settle the request. */
  carry: () => void;
};

const waiting = new Map<YieldedSourceReply, (sourceRunId: string) => boolean>();

const logSettlementError = (error: unknown) =>
  defaultRuntime.error?.(`source reply continuation: ${formatErrorMessage(error)}`);

/**
 * Gives every request the same answer. One request that took it is enough; the error of another one
 * is logged. Throws an error when none took it.
 */
export async function settleYieldedReplies(
  replies: readonly YieldedSourceReply[],
  ...answer: Parameters<YieldedSourceReply["settle"]>
): Promise<boolean> {
  const results = await Promise.allSettled(replies.map((reply) => reply.settle(...answer)));
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  const taken = results.some((result) => result.status === "fulfilled" && result.value);
  if (errors.length > 0 && !taken) {
    throw errors[0];
  }
  errors.forEach(logSettlementError);
  return taken;
}

/** Keeps a request open until a resumed turn answers it or its last command is released. */
export function holdSourceReplyForCommands(params: {
  runId: string;
  commands: readonly ProcessSession[];
  signal: AbortSignal;
  deliver: YieldedSourceReply["settle"];
}): void {
  const { runId, signal } = params;
  const pending = new Set(params.commands);
  const sources = new Set(params.commands.map((command) => command.startedByRunId));
  const awaitsOwnCommand = () => [...pending].some((command) => command.startedByRunId === runId);
  let settled = false;
  let stopped = false;
  const reply: YieldedSourceReply = {
    async settle(payloads, completion) {
      waiting.delete(reply);
      if (settled) {
        return false;
      }
      settled = true;
      signal.removeEventListener("abort", abort);
      return params.deliver(payloads, completion);
    },
    carry: () => void waiting.delete(reply),
  };
  const end = (completion: QueuedFollowupReplyBatch["completion"]) =>
    void runOutsideAdmittedTurnScopes(() => reply.settle([], completion)).catch(logSettlementError);
  const abort = () => end({ kind: "aborted" });
  waiting.set(
    reply,
    (sourceRunId) => sources.has(sourceRunId) && (sourceRunId === runId || !awaitsOwnCommand()),
  );
  signal.addEventListener("abort", abort, { once: true });
  for (const command of params.commands) {
    onYieldWaitReleased(command, (adopted) => {
      pending.delete(command);
      stopped ||=
        command.requestCancelled === true ||
        isConfirmedRequestedStop(command) ||
        readExecRequestOwners(command)?.some((owner) => owner.signal.aborted) === true;
      if (!waiting.has(reply) || (stopped ? awaitsOwnCommand() : pending.size > 0)) {
        return;
      }
      end(
        stopped
          ? { kind: "aborted" }
          : adopted
            ? { kind: "completed" }
            : { kind: "failed", error: "The command did not resume the chat." },
      );
    });
  }
  if (signal.aborted) {
    abort();
  }
}

/**
 * Gives a turn that a command of `sourceRunId` resumed the requests that it answers. `read` is
 * undefined while there are none, and stays an array after they are settled.
 */
export function claimYieldedSourceReplies(sourceRunId: string | undefined, signal: AbortSignal) {
  let claimed = false;
  let carried: YieldedSourceReply[] | undefined;
  const read = () => {
    const replies = sourceRunId
      ? [...waiting].flatMap(([reply, answers]) => (answers(sourceRunId) ? [reply] : []))
      : [];
    claimed ||= replies.length > 0;
    return claimed ? replies : undefined;
  };
  const settleCarried = async (
    replies: YieldedSourceReply[],
    { payloads, completion }: Pick<QueuedFollowupReplyBatch, "payloads" | "completion">,
  ) => {
    const taken = await settleYieldedReplies(replies, payloads, completion);
    if (!taken && payloads.length > 0) {
      throw new Error("No waiting request took the answer.");
    }
    return taken;
  };
  return {
    read,
    bindDelivery: (
      deliver: (batch: QueuedFollowupReplyBatch) => Promise<void>,
    ): QueuedFollowupReplyDelivery =>
      Object.assign(
        async (batch: QueuedFollowupReplyBatch) => {
          if (carried) {
            await settleCarried(carried, batch);
          } else {
            await deliver(batch);
          }
        },
        {
          deliverAfterCommands: (batch: QueuedFollowupReplyBatch) =>
            settleCarried(carried ?? [], batch),
          ownsCompletion: () => read() !== undefined,
          onYielded: () => {
            const replies = read() ?? [];
            carried = replies;
            replies.forEach((reply) => reply.carry());
            signal.addEventListener(
              "abort",
              () =>
                void settleCarried(replies, {
                  payloads: [],
                  completion: { kind: "aborted" },
                }).catch(logSettlementError),
              { once: true },
            );
          },
        },
      ),
  };
}
