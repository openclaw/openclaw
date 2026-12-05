import type { CliBackendTurnInterrupt } from "../../plugins/cli-backend.types.js";
import type { CliOutput, CliToolResultDelta } from "../cli-output-contracts.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { isResumingAlreadyPendingSessionsYieldResult } from "../tools/sessions-yield-tool.js";

export type CliTerminalSourceReply = {
  mirrorKey?: string;
  nativeCheckpoint?: CliToolResultDelta["nativeCheckpoint"];
};

type CliTurnInterruptReason = Parameters<CliBackendTurnInterrupt["interrupt"]>[0];

/** Sends one graceful turn end once both its reason and the backend capability are known. */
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
    // The execution owner joins this promise and cancels the transport on failure.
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
      // A confirmed final send ends an interruptible turn at its receipt, even
      // when Claude has queued a conclusion. Only a local mirror can anchor that receipt.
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

/**
 * Ends the turn once a sessions_yield result is consumed: a real yield, or an earlier
 * turn's already-pending wait after this turn delivered its visible reply. That earlier
 * wake resumes the session, so trailing assistant text is not a reply (embedded parity).
 */
export function createCliYieldTurnEnd(
  turnInterrupt: ReturnType<typeof createCliTurnInterruptRequest>,
) {
  let yielded = false;
  // Per input: a steered input must deliver its own reply before its yield ends the turn.
  let deliveredForInput = false;
  let pendingAfterSourceReply = false;
  // A progress post is not the reply; the text written before the yield still is.
  let repliedForInput = false;
  // The answer the model wrote before the sessions_yield call that ends the turn
  // (embedded parity: the turn's last assistant text is its reply).
  let textBeforeYield: string | undefined;
  return {
    yielded: () => yielded,
    /** A supported yield or source-reply interrupt owns the turn's end; later text is not a reply. */
    suppressesAssistantOutput: () =>
      (yielded || turnInterrupt.reason() === "source_reply") && turnInterrupt.isSupported(),
    markYielded() {
      yielded = true;
    },
    markDelivered(delivered: boolean, progress = false) {
      deliveredForInput ||= delivered;
      repliedForInput ||= delivered && !progress;
    },
    beginInput() {
      deliveredForInput = false;
      repliedForInput = false;
      pendingAfterSourceReply = false;
      textBeforeYield = undefined;
    },
    onToolStart(toolName: string, text: string | undefined) {
      // Once the turn's end is requested, later queued calls cannot replace its answer.
      if (!turnInterrupt.reason() && stripOpenClawMcpToolPrefix(toolName) === "sessions_yield") {
        textBeforeYield = text;
      }
    },
    /** The yielded turn's reply, unless this input already delivered one. */
    replyBeforeYield: () => (yielded && !repliedForInput ? textBeforeYield : undefined),
    observe(toolName: string, call: { outcome: string; result?: unknown }) {
      pendingAfterSourceReply ||=
        deliveredForInput &&
        call.outcome === "completed" &&
        isResumingAlreadyPendingSessionsYieldResult(toolName, call.result);
    },
    onToolResult(toolName: string, isError: boolean | undefined) {
      if (isError || stripOpenClawMcpToolPrefix(toolName) !== "sessions_yield") {
        return;
      }
      if (yielded) {
        // Native's tool-result record confirms the yield response was consumed before interruption.
        turnInterrupt.request("yield");
      } else if (pendingAfterSourceReply) {
        turnInterrupt.request("source_reply");
      }
    },
  };
}
