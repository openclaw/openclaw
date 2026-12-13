// Bridges ACP transcript events into persisted OpenClaw session transcripts.
import { resolveAcpSessionCwd } from "@openclaw/acp-core/runtime/session-identifiers";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { persistAcpTurnTranscript } from "../../agents/command/transcript-persistence.js";
import { resolveSessionStorePathCore } from "../../config/sessions.js";
import { conversationIdentityFromMsgContext } from "../../config/sessions/conversation-identity-inbound.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { PrepareAssistantTranscriptMessage } from "../../config/sessions/transcript-assistant-delivery.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import type { ReplyDispatchAssistantTranscript } from "../get-reply-options.types.js";
import type { FinalizedRuntimeMsgContext } from "../templating.js";
import { telegramReplyPreview } from "./inbound-meta.current-message.js";

export async function persistAcpDispatchTranscript(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  expectedSessionId?: string;
  promptText: string;
  ctx?: FinalizedRuntimeMsgContext;
  finalText: string;
  terminalOutcome: AgentRunTerminalOutcome;
  meta?: SessionAcpMeta;
  threadId?: string | number;
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
  prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
  assistantIdempotencyKey?: string;
}): Promise<ReplyDispatchAssistantTranscript | undefined> {
  const promptText = params.promptText.trim();
  const finalText = params.finalText.trim();
  const { ctx } = params;
  const preview = !ctx || params.userTurnTranscriptRecorder ? undefined : telegramReplyPreview(ctx);
  if (!promptText && !finalText && !preview && !params.userTurnTranscriptRecorder) {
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
    transcriptBody: promptText,
    userInput:
      ctx && preview
        ? {
            text: promptText,
            replyToPreview: preview,
            media: ctx.media,
            transport: {
              channel: "telegram",
              conversationRef: conversationIdentityFromMsgContext({ ctx })?.conversationRef,
              messageId:
                normalizeOptionalString(ctx.MessageSidFull) ??
                normalizeOptionalString(ctx.MessageSid),
              replyToId:
                normalizeOptionalString(ctx.ReplyToIdFull) ??
                normalizeOptionalString(ctx.ReplyToId),
              threadId: ctx.MessageThreadId == null ? undefined : String(ctx.MessageThreadId),
            },
          }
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
