import {
  embeddedAgentLog,
  formatErrorMessage,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  appendSessionTranscriptMessageByIdentity,
  publishSessionTranscriptUpdateByIdentity,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { codexCompactionContextUsage } from "./event-projector-usage.js";

const CONTEXT_COMPACTION_CUSTOM_TYPE = "openclaw.context-compaction";

const CONTEXT_COMPACTION_ID_PREFIX = "codex-context-compaction:";

export function codexCompactedHistoryStart(recordedBy: number, hasPromptHooks = false) {
  return { idPrefix: CONTEXT_COMPACTION_ID_PREFIX, recordedBy, hasPromptHooks };
}

export async function persistCodexContextCompactionActivity(params: {
  sessionTarget?: EmbeddedRunAttemptParams["sessionTarget"];
  config?: EmbeddedRunAttemptParams["config"];
  cwd?: string;
  runId?: string;
  provider?: string;
  model?: string;
  tokensAfter?: number;
  threadId: string;
  turnId: string;
  itemId: string;
  timestamp: number;
}): Promise<void> {
  const target = params.sessionTarget;
  if (!target?.sessionId || !target.sessionKey || !target.storePath) {
    return;
  }
  const activityId = `${CONTEXT_COMPACTION_ID_PREFIX}${params.threadId}:${params.turnId}:${params.itemId}`;
  const message = {
    role: "custom" as const,
    customType: CONTEXT_COMPACTION_CUSTOM_TYPE,
    content: "Context compacted",
    display: true,
    excludeFromContext: true,
    provider: params.provider,
    model: params.model,
    usage: {
      contextUsage: codexCompactionContextUsage(params.tokensAfter),
    },
    details: {
      kind: "context_compaction",
      backend: "codex-app-server",
      threadId: params.threadId,
      turnId: params.turnId,
      itemId: params.itemId,
      ...(params.runId ? { runId: params.runId } : {}),
    },
    __openclaw: { itemId: params.itemId, ...(params.runId ? { runId: params.runId } : {}) },
    timestamp: params.timestamp,
    idempotencyKey: activityId,
  };
  try {
    const appended = await appendSessionTranscriptMessageByIdentity({
      agentId: target.agentId,
      sessionId: target.sessionId,
      sessionKey: target.sessionKey,
      storePath: target.storePath,
      config: params.config,
      cwd: params.cwd,
      eventId: activityId,
      message,
    });
    if (!appended?.appended) {
      return;
    }
    await publishSessionTranscriptUpdateByIdentity({
      agentId: target.agentId,
      sessionId: target.sessionId,
      sessionKey: target.sessionKey,
      storePath: target.storePath,
      update: {
        message: appended.message,
        messageId: appended.messageId,
        ...(appended.anchor ? { anchor: appended.anchor } : {}),
        ...(params.runId ? { runId: params.runId } : {}),
      },
    });
  } catch (error) {
    embeddedAgentLog.warn("failed to persist codex context compaction activity", {
      error: formatErrorMessage(error),
      itemId: params.itemId,
    });
  }
}
