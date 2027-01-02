import type { CliBackendTurnInterrupt } from "../../plugins/cli-backend.types.js";
import type { CliOutput, CliToolResultDelta } from "../cli-output-contracts.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { isResumingAlreadyPendingSessionsYieldResult } from "../tools/sessions-yield-tool.js";

export type CliTerminalSourceReply = {
  mirrorKey?: string;
  nativeCheckpoint?: CliToolResultDelta["nativeCheckpoint"];
};

type CliTurnInterruptReason = Parameters<CliBackendTurnInterrupt["interrupt"]>[0];

export function createCliTurnInterruptRequest() {
  let interrupt: CliBackendTurnInterrupt | undefined;
  let supported = false;
  let requested:
    | { reason: CliTurnInterruptReason; sourceReply?: CliTerminalSourceReply }
    | undefined;
  let pending: Promise<void> | undefined;
  const flush = () => {
    if (!requested || !interrupt || pending) {
      return;
    }
    const target = interrupt;
    const { reason } = requested;
    pending = Promise.resolve().then(() => target.interrupt(reason));
    void pending.catch(() => {});
  };
  return {
    register(next: CliBackendTurnInterrupt | undefined) {
      interrupt = next;
      supported ||= next !== undefined;
      flush();
    },
    request(reason: CliTurnInterruptReason, sourceReply?: CliTerminalSourceReply) {
      requested ??= { reason, sourceReply };
      flush();
    },
    isSupported: () => supported,
    reason: () => requested?.reason,
    sourceReplyEvidence(
      latest: CliTerminalSourceReply | undefined,
      checkpoint: CliOutput["resumeCheckpointId"],
    ): Pick<CliOutput, "terminalSourceReplyDelivered" | "sourceReplyCheckpoint"> {
      const endingReply = supported ? requested?.sourceReply : undefined;
      const reply = endingReply ?? latest;
      if (!reply) {
        return {};
      }
      const receipt = reply.nativeCheckpoint;
      return {
        terminalSourceReplyDelivered: true,
        ...(reply.mirrorKey &&
        receipt &&
        (endingReply || (receipt.assistantId !== undefined && checkpoint === receipt.assistantId))
          ? { sourceReplyCheckpoint: { mirrorKey: reply.mirrorKey, resultId: receipt.resultId } }
          : {}),
      };
    },
    wait: () => pending,
  };
}

export function createCliYieldTurnEnd(
  turnInterrupt: ReturnType<typeof createCliTurnInterruptRequest>,
  options: { isOptionalSettleWake?: () => boolean } = {},
) {
  let yielded = false;
  let deliveredForInput = false;
  let pendingAfterSourceReply = false;
  let completedNatively: CliTurnInterruptReason | undefined;
  return {
    yielded: () => yielded,
    suppressesAssistantOutput: () =>
      completedNatively !== undefined ||
      ((yielded || turnInterrupt.reason() === "source_reply") && turnInterrupt.isSupported()),
    completeNatively(this: void) {
      if (turnInterrupt.reason() !== undefined) {
        return false;
      }
      completedNatively ??= yielded
        ? "yield"
        : pendingAfterSourceReply
          ? "source_reply"
          : undefined;
      return completedNatively !== undefined;
    },
    isNativeSourceReply: () => completedNatively === "source_reply",
    markYielded() {
      yielded = true;
    },
    markDelivered(delivered: boolean) {
      deliveredForInput ||= delivered;
    },
    beginInput() {
      deliveredForInput = false;
      pendingAfterSourceReply = false;
    },
    observe(toolName: string, call: { outcome: string; result?: unknown }) {
      pendingAfterSourceReply ||=
        call.outcome === "completed" &&
        isResumingAlreadyPendingSessionsYieldResult(toolName, call.result) &&
        (deliveredForInput || options.isOptionalSettleWake?.() === true);
    },
    onToolResult(toolName: string, isError: boolean | undefined) {
      if (
        completedNatively ||
        isError ||
        stripOpenClawMcpToolPrefix(toolName) !== "sessions_yield"
      ) {
        return;
      }
      if (yielded) {
        turnInterrupt.request("yield");
      } else if (pendingAfterSourceReply) {
        turnInterrupt.request("source_reply");
      }
    },
  };
}
