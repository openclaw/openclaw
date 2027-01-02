import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { readSessionPendingInputReceiptsInWorker } from "../../config/sessions/session-pending-input-receipts.js";
import {
  holdSessionControllerSourceWithdrawal,
  replaceSessionControllerInput,
  type SessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import {
  getRpcSourceForGateway,
  isRpcSourceWaitingForTurn,
} from "../../sessions/session-controller.rpc-sources.js";
import { buildRunUserTurnIdempotencyKey } from "../../sessions/user-turn-transcript.metadata.js";
import {
  canRequesterAbortChatRun,
  captureChatAbortAuthority,
  getChatRunAbortAuthority,
} from "./chat-abort-authorization.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export async function holdReplacedQueuedInput(
  options: GatewayRequestHandlerOptions,
  runId: string,
  next: SessionControllerInput,
  scope: Parameters<typeof readSessionPendingInputReceiptsInWorker>[0],
) {
  const { context, respond } = options;
  const source = getRpcSourceForGateway(runId, context.resolveGatewayContext);
  const { requester } = captureChatAbortAuthority(options);
  if (
    !source ||
    source.input.mailbox !== next.mailbox ||
    source.input.withdrawalHolds ||
    source.input.injection ||
    !isRpcSourceWaitingForTurn(source)
  ) {
    const [receipt] = await readSessionPendingInputReceiptsInWorker(scope, { runIds: [runId] });
    if (receipt?.state === "pending" && !receipt.cancelled) {
      respondError(
        respond,
        ErrorCodes.UNAVAILABLE,
        "The original message is busy, so this edit is still waiting. Try again in a moment.",
        { retryable: true },
      );
      return undefined;
    }
    respondError(
      respond,
      ErrorCodes.INVALID_REQUEST,
      `The original message ${receipt?.state === "consumed" ? "already started" : "was removed"}, so this edit wasn’t sent. Retry to send it as a new message, or remove it.`,
      { details: { reason: "queued-message-gone" } },
    );
    return undefined;
  }
  const { input, adapter } = source;
  const sender = adapter.initiatingPersonalOperator?.profileId;
  if (
    !canRequesterAbortChatRun(getChatRunAbortAuthority(source), requester) ||
    (sender && sender !== next.sourceAdapter?.initiatingPersonalOperator?.profileId)
  ) {
    respondError(
      respond,
      ErrorCodes.INVALID_REQUEST,
      "Only the person who sent this message can edit it.",
    );
    return undefined;
  }
  const hold = holdSessionControllerSourceWithdrawal(input);
  return {
    idempotencyKey: buildRunUserTurnIdempotencyKey(runId),
    async reservePlace(nextRunId: string, target: Parameters<typeof patchSessionEntryCore>[0]) {
      await patchSessionEntryCore(target, ({ queueOrder }) =>
        queueOrder?.includes(runId) && !queueOrder.includes(nextRunId)
          ? { queueOrder: queueOrder.toSpliced(queueOrder.indexOf(runId) + 1, 0, nextRunId) }
          : null,
      );
    },
    commit() {
      replaceSessionControllerInput(input, next);
      adapter.abortStopReason ??= "rpc";
      adapter.abortDiagnosticReason ??= "rpc";
      hold.commit("rpc");
    },
    [Symbol.dispose]: () => hold.release(),
  };
}
