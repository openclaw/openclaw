import { isAbortError } from "../../infra/abort-signal.js";
import type { CliNativeReply, CliOutput } from "../cli-output-contracts.js";
import { persistCliAssistantTranscript } from "./cli-run-transcript.js";
import type { RunCliAgentParams } from "./types.js";

/** One attempt's completed Claude text records; a failed attempt still keeps them. */
export function collectCliNativeReplies(runParams: RunCliAgentParams, modelId: string) {
  const replies = new Map<string, CliNativeReply>();
  const committed = new Set<string>();
  return {
    replies,
    committed,
    handlers: {
      onNativeSteerBoundary: async (
        mirroredReplies?: CliOutput["messagingToolSourceReplyPayloads"],
      ) => {
        const mirrored = new Set(mirroredReplies?.map((payload) => payload.text?.trim()));
        for (const reply of replies.values()) {
          if (committed.has(reply.externalId) || mirrored.has(reply.text.trim())) {
            continue;
          }
          const receipt = await persistCliAssistantTranscript({
            runParams,
            modelId,
            text: reply.text,
            stopReason: "stop",
            interim: true,
            nativeIdentity: { cliSessionId: reply.cliSessionId, externalId: reply.externalId },
            timestamp: reply.timestamp,
          });
          if (receipt.owned) {
            committed.add(reply.externalId);
          }
        }
      },
      onNativeReply: (reply: CliNativeReply) => {
        replies.set(reply.externalId, reply);
      },
    },
    persistFailed: (error: unknown) =>
      persistCliAssistantTranscript({
        runParams,
        text: "",
        modelId,
        stopReason: isAbortError(error) ? "aborted" : "error",
        nativeReplies: [...replies.values()].filter((reply) => !committed.has(reply.externalId)),
      }),
  };
}
