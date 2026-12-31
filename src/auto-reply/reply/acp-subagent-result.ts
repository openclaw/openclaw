import { narrowToolsAllowToSenderCeiling } from "../../agents/agent-command-execution-identity.js";
import { prepareAgentRunTerminalReply } from "../../agents/agent-run-terminal-reply.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope-config.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { projectAgentHarnessTranscriptMessageForDisplay } from "../../agents/harness/transcript-visibility.js";
import { captureRequesterOrigin } from "../../agents/requester-origin.js";
import type { PrepareAssistantTranscriptMessage } from "../../config/sessions/transcript-assistant-delivery.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { toolGrantNames } from "../../shared/tool-grant.js";
import type { PreparedAgentRunStart } from "../get-reply-options.types.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import { admittedSessionSettingsRestrictRuntime } from "./dispatch-from-config.events.js";
import type { PrepareDispatchOperationReadyState } from "./dispatch-from-config.prepare-operation.js";
import { readReplySourceInput } from "./reply-source-binding.js";

export async function prepareAcpSubagentResult(state: PrepareDispatchOperationReadyState) {
  const { ctx, cfg, sessionAgentId: agentId } = state;
  const options = state.params.replyOptions;
  const event = options?.internalEventExecution;
  const { entry, store, storePath } = state.sessionStoreEntry;
  const sessionKey = state.acpDispatchSessionKey;
  const operation = state.getDispatchReplyOperation();
  if (!options || !event || !entry || !sessionKey || !operation) {
    throw new Error("A helper result needs its admitted ACP session");
  }
  options.onReplyOperationAdmitted?.(operation);
  const recorder = (options.userTurnTranscriptRecorder ??= createUserTurnTranscriptRecorder({
    input: {
      text: ctx.agentText,
      display: false,
      requesterOrigin:
        event.requesterOrigin ?? captureRequesterOrigin({ ...event.turnSender, sessionKey }),
      subagentCompletions: event.subagentCompletions,
      idempotencyKey: ctx.MessageSid,
      provenance: ctx.InputProvenance,
    },
    inputAlreadyAccepted: true,
    trackInputCompletion: true,
    target: () => ({
      sessionId: entry.sessionId,
      sessionKey,
      sessionEntry: entry,
      sessionStore: store,
      storePath,
      agentId,
      cwd: resolveAgentWorkspaceDir(cfg, agentId),
      config: cfg,
    }),
    errorContext: "ACP helper result",
    beforeMessageWrite: runAgentHarnessBeforeMessageWriteHook,
  }));
  await event.prepareInput?.(recorder, readReplySourceInput(options)?.abortSignal);
  let started: PreparedAgentRunStart | undefined;
  let answer: string | undefined;
  let silent = false;
  const restricted =
    options.senderPermissionMode !== undefined ||
    admittedSessionSettingsRestrictRuntime(options.admittedSessionSettings);
  return {
    toolsAllow: restricted
      ? toolGrantNames(narrowToolsAllowToSenderCeiling(options.toolsAllow))
      : options.toolsAllow,
    onPreparedAgentRunStart: (start: PreparedAgentRunStart) => {
      started = start;
      event.onStarted(start.runId);
    },
    prepareAssistantTranscriptMessage: ((message, text) => {
      answer = text;
      return projectAgentHarnessTranscriptMessageForDisplay({
        hidden: false,
        privateCompletion: event.privateCompletion,
        message,
      });
    }) satisfies PrepareAssistantTranscriptMessage,
    recordProcessed: ((outcome, details) => {
      silent = details?.reason === "silent";
      state.recordProcessed(outcome, details);
    }) satisfies typeof state.recordProcessed,
    settle: async () => {
      if (!started) {
        return;
      }
      const status = started.options?.getResult().terminalOutcome?.status;
      const aborted = operation.abortSignal.aborted;
      if (!aborted && !recorder.hasPersisted()) {
        await recorder.persistApproved();
      }
      const { text, terminalReply } = prepareAgentRunTerminalReply({
        rawText: silent ? SILENT_REPLY_TOKEN : answer,
      });
      await event.onTerminal(
        started.runId,
        aborted ? "aborted" : status === "ok" ? "completed" : "failed",
        {
          payloads: text ? [{ text }] : [],
          meta: { durationMs: Date.now() - operation.startedAtMs, terminalReply },
        },
      );
    },
  };
}
