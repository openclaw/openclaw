import {
  setReplyPayloadMetadata,
  type ReplyPayloadMetadata,
} from "../../../auto-reply/reply-payload.js";
import { sanitizeAgentRunTerminalReply } from "../../agent-run-terminal-reply.js";
import { withAgentTerminalPayloadSnapshot } from "../../agent-terminal-snapshot.js";
import { visibleMessagingToolEvidence } from "../../embedded-agent-messaging-evidence.js";
import { hasCommittedMessagingToolDeliveryEvidence } from "../delivery-evidence.js";
import type { EmbeddedAgentMeta, EmbeddedAgentRunResult } from "../types.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

export function buildEmbeddedRunBlockedResult(input: {
  text: string;
  errorKind: NonNullable<EmbeddedAgentRunResult["meta"]["error"]>["kind"];
  errorMessage: string;
  durationMs: number;
  agentMeta: EmbeddedAgentMeta;
  attempt?: Pick<EmbeddedRunAttemptResult, "systemPromptReport" | "agentTerminal" | "terminal"> &
    Partial<
      Pick<
        EmbeddedRunAttemptResult,
        "messagingToolSentTargets" | "messagingToolSentTexts" | "messagingToolSentMediaUrls"
      >
    >;
  replayInvalid: boolean;
  finalPromptText?: string;
  providerFailure?: ReplyPayloadMetadata["providerFailure"];
}): EmbeddedAgentRunResult {
  const agentTerminal =
    input.attempt?.terminal.kind === "failed" &&
    input.attempt.terminal.source === "prompt" &&
    !input.replayInvalid
      ? input.attempt.agentTerminal
      : undefined;
  const delivery = {
    ...visibleMessagingToolEvidence(
      input.attempt?.messagingToolSentTargets ?? [],
      input.attempt?.messagingToolSentTexts ?? [],
    ),
    messagingToolSentMediaUrls: input.attempt?.messagingToolSentMediaUrls,
  };
  const payload = withAgentTerminalPayloadSnapshot(
    { text: input.text, isError: true },
    agentTerminal,
  );
  return {
    payloads: [
      input.providerFailure
        ? setReplyPayloadMetadata(payload, { providerFailure: input.providerFailure })
        : payload,
    ],
    ...delivery,
    didSendViaMessagingTool: hasCommittedMessagingToolDeliveryEvidence(delivery),
    meta: {
      durationMs: input.durationMs,
      agentMeta: input.agentMeta,
      agentTerminal,
      systemPromptReport: input.attempt?.systemPromptReport,
      finalAssistantVisibleText: input.text,
      finalAssistantRawText: input.text,
      terminalReply: sanitizeAgentRunTerminalReply(input.text),
      finalPromptText: input.finalPromptText,
      replayInvalid: input.replayInvalid,
      livenessState: "blocked",
      error: { kind: input.errorKind, message: input.errorMessage },
    },
  };
}
