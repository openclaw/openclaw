import { resolveAcpSessionCwd } from "@openclaw/acp-core/runtime/session-identifiers";
import type { AcpRuntimeTurnUsage } from "@openclaw/acp-core/runtime/types";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { persistAcpTurnTranscript } from "../../agents/command/transcript-persistence.js";
import { resolveSessionStorePathCore } from "../../config/sessions.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { PrepareAssistantTranscriptMessage } from "../../config/sessions/transcript-assistant-delivery.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { UserTurnInput } from "../../sessions/user-turn-input.types.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import type { ReplyDispatchAssistantTranscript } from "../get-reply-options.types.js";

export async function persistAcpDispatchTranscript(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  expectedSessionId?: string;
  promptText: string;
  transcriptPromptText?: string;
  media?: UserTurnInput["media"];
  finalText: string;
  terminalOutcome: AgentRunTerminalOutcome;
  meta?: SessionAcpMeta;
  threadId?: string | number;
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
  prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
  assistantIdempotencyKey?: string;
  turnUsage?: AcpRuntimeTurnUsage;
}): Promise<ReplyDispatchAssistantTranscript | undefined> {
  const promptText = params.promptText;
  const transcriptPromptText = (params.transcriptPromptText ?? promptText).trim();
  const finalText = params.finalText.trim();
  if (!promptText.trim() && !finalText && !params.media?.length) {
    return undefined;
  }

  const sessionAgentId = params.agentId;
  const storePath = resolveSessionStorePathCore(params.cfg.session?.store, {
    agentId: sessionAgentId,
  });
  const sessionEntry = await readSessionEntryReadOnlyInWorker({
    agentId: sessionAgentId,
    sessionKey: params.sessionKey,
    storePath,
  });
  const sessionId = sessionEntry?.sessionId;
  if (!sessionId) {
    throw new Error(`unknown ACP session key: ${params.sessionKey}`);
  }
  if (params.expectedSessionId && sessionId !== params.expectedSessionId) {
    throw new Error("ACP transcript session changed before the turn could be persisted.");
  }

  const result = await persistAcpTurnTranscript({
    body: promptText,
    transcriptBody: transcriptPromptText,
    userInput: params.media?.length
      ? { text: transcriptPromptText, media: params.media }
      : undefined,
    finalText,
    terminalOutcome: params.terminalOutcome,
    sessionId,
    expectedSessionId: params.expectedSessionId,
    sessionKey: params.sessionKey,
    sessionEntry,
    storePath,
    sessionAgentId,
    threadId: params.threadId,
    sessionCwd: resolveAcpSessionCwd(params.meta) ?? process.cwd(),
    config: params.cfg,
    userTurnTranscriptRecorder: params.userTurnTranscriptRecorder,
    prepareAssistantTranscriptMessage: params.prepareAssistantTranscriptMessage,
    assistantIdempotencyKey: params.assistantIdempotencyKey,
    ...(params.turnUsage ? { turnUsage: params.turnUsage } : {}),
  });
  if (result.kind === "session-rebound") {
    throw new Error("ACP transcript session changed before the turn could be persisted.");
  }
  return result.assistantTranscript && params.assistantIdempotencyKey
    ? {
        agentId: sessionAgentId,
        sessionId,
        sessionKey: params.sessionKey,
        storePath,
        messageId: result.assistantTranscript.messageId,
        anchor: result.assistantTranscript.anchor,
        idempotencyKey: params.assistantIdempotencyKey,
      }
    : undefined;
}
