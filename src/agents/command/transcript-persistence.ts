/** Persists CLI and ACP command fallbacks through the shared transcript owner. */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { getReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import {
  persistSessionTranscriptTurn,
  type TranscriptMessageAppendResult,
} from "../../config/sessions/session-accessor.js";
import type { PrepareAssistantTranscriptMessage } from "../../config/sessions/transcript-assistant-delivery.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { StopReason, Usage } from "../../llm/types.js";
import { normalizeInputProvenance, type InputProvenance } from "../../sessions/input-provenance.js";
import type {
  PersistedUserTurnMessage,
  UserTurnInput,
} from "../../sessions/user-turn-input.types.js";
import {
  buildPersistedUserTurnMessage,
  preparePersistedUserTurnMessageForTranscriptWrite,
  type UserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import {
  classifyAgentRunTerminalOutcome,
  type AgentRunTerminalOutcome,
} from "../agent-run-terminal-outcome.js";
import { cliUsageItemId } from "../cli-runner/assistant-identity.js";
import { resolveCliTranscriptUsage, type CliTranscriptUsage } from "../cli-transcript-usage.js";
import type { EmbeddedAgentRunResult } from "../embedded-agent.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../harness/hook-helpers.js";
import { projectAgentHarnessTranscriptMessageForDisplay } from "../harness/transcript-visibility.js";
import { buildUsageWithNoCost } from "../stream-message-shared.js";

type TextTurnTranscriptContext = {
  inputProvenance?: InputProvenance;
  privateCompletion?: true;
  body: string;
  transcriptBody?: string;
  sessionId: string;
  sessionKey: string;
  sessionFile?: string;
  sessionEntry: SessionEntry | undefined;
  sessionStore?: Record<string, SessionEntry>;
  storePath?: string;
  sessionAgentId: string;
  threadId?: string | number;
  sessionCwd: string;
  config: OpenClawConfig;
  runId?: string;
};

type PersistTextTurnTranscriptParams = TextTurnTranscriptContext & {
  prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
  userMessage?: PersistedUserTurnMessage;
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
  assistantIdempotencyKey?: string;
  expectedSessionId?: string;
  finalText: string;
  skipAssistantTurn?: boolean;
  assistantUsageOnly?: boolean;
  assistant: {
    api: string;
    provider: string;
    model: string;
    stopReason: StopReason;
    usage?: CliTranscriptUsage & { cost?: Partial<Usage["cost"]> };
  };
};

type PersistTextTurnTranscriptResult =
  | {
      kind: "persisted";
      sessionEntry: SessionEntry | undefined;
      assistantTranscript?: TranscriptMessageAppendResult<unknown>;
    }
  | { kind: "session-rebound"; sessionEntry: undefined };

const ACP_TRANSCRIPT_USAGE = buildUsageWithNoCost({});
function resolveTranscriptUsage(usage: PersistTextTurnTranscriptParams["assistant"]["usage"]) {
  if (!usage) {
    return ACP_TRANSCRIPT_USAGE;
  }
  const resolved = buildUsageWithNoCost({
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.total,
  });
  if (usage.cost) {
    Object.assign(resolved.cost, usage.cost);
  }
  if (usage.cacheWrite1h) {
    resolved.cacheWrite1h = usage.cacheWrite1h;
  }
  return usage.contextUsage ? { ...resolved, contextUsage: usage.contextUsage } : resolved;
}

async function persistTextTurnTranscript(
  params: PersistTextTurnTranscriptParams,
): Promise<PersistTextTurnTranscriptResult> {
  const promptText = params.transcriptBody ?? params.body;
  const replyText = params.skipAssistantTurn === true ? "" : params.finalText;
  const persistAssistantUsage =
    params.skipAssistantTurn !== true && params.assistantUsageOnly === true;
  const userMessage =
    params.userMessage ??
    (params.userTurnTranscriptRecorder
      ? await params.userTurnTranscriptRecorder.resolveMessage()
      : promptText
        ? buildPersistedUserTurnMessage({
            text: promptText,
            timestamp: Date.now(),
            provenance: params.inputProvenance,
          })
        : undefined);
  if (!userMessage && !replyText && !persistAssistantUsage) {
    return { kind: "persisted", sessionEntry: params.sessionEntry };
  }
  const inputProvenance =
    params.inputProvenance ?? normalizeInputProvenance(userMessage?.provenance);

  const messages = [];
  if (userMessage) {
    messages.push({
      message: userMessage,
      // Early persistence already owns this row, even when the input has no message key.
      eventId: params.userTurnTranscriptRecorder?.getAdmissionReceipt()?.entryId,
      idempotencyLookup: "scan" as const,
      workerPreparation: {
        prepareMessageAfterIdempotencyCheck: (message: unknown) => {
          const prepared = preparePersistedUserTurnMessageForTranscriptWrite(
            // SAFETY: This per-entry callback receives the typed user row attached above.
            message as PersistedUserTurnMessage,
            {
              agentId: params.sessionAgentId,
              sessionKey: params.sessionKey,
              beforeMessageWrite: runAgentHarnessBeforeMessageWriteHook,
            },
          );
          return prepared
            ? projectAgentHarnessTranscriptMessageForDisplay({
                hidden: params.privateCompletion === true,
                inputProvenance,
                message: prepared,
              })
            : undefined;
        },
      },
    });
  }

  if (replyText || persistAssistantUsage) {
    const prepareAssistantTranscriptMessage = params.prepareAssistantTranscriptMessage;
    messages.push({
      idempotencyLookup: "scan-assistant" as const,
      message: {
        role: "assistant",
        ...(params.assistantIdempotencyKey
          ? { idempotencyKey: params.assistantIdempotencyKey }
          : {}),
        content: replyText ? [{ type: "text", text: replyText }] : [],
        api: params.assistant.api,
        provider: params.assistant.provider,
        model: params.assistant.model,
        usage: resolveTranscriptUsage(params.assistant.usage),
        stopReason: params.assistant.stopReason,
        timestamp: Date.now(),
      },
      workerPreparation: {
        prepareMessageAfterIdempotencyCheck: (message: unknown) => {
          // SAFETY: This append creates the assistant row above; the preparer cannot receive another row.
          const assistant = message as Parameters<PrepareAssistantTranscriptMessage>[0];
          return projectAgentHarnessTranscriptMessageForDisplay({
            runId: params.runId,
            hidden: params.privateCompletion === true || persistAssistantUsage,
            inputProvenance,
            message: prepareAssistantTranscriptMessage
              ? prepareAssistantTranscriptMessage(assistant, replyText)
              : assistant,
          });
        },
      },
    });
  }

  const turn = await persistSessionTranscriptTurn(
    {
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      sessionFile: params.sessionFile,
      sessionEntry: params.sessionEntry,
      sessionStore: params.sessionStore,
      storePath: params.storePath,
      agentId: params.sessionAgentId,
      threadId: params.threadId,
    },
    {
      config: params.config,
      cwd: params.sessionCwd,
      messages,
      runId: params.runId,
      publishWhen: "always",
      touchSessionEntry: true,
      updateMode: params.runId ? "inline" : "file-only",
      expectedSessionId:
        params.expectedSessionId ??
        (params.sessionStore && params.storePath ? params.sessionId : undefined),
    },
  );
  if (turn.rejectedReason === "session-rebound") {
    return { kind: "session-rebound", sessionEntry: undefined };
  }
  const persistedUser = turn.messages.find(
    (entry) => asOptionalRecord(entry.message)?.role === "user",
  );
  if (persistedUser) {
    params.userTurnTranscriptRecorder?.markRuntimePersisted(
      // SAFETY: The typed user-write hook above is the only producer of this batch's user row.
      persistedUser.message as PersistedUserTurnMessage,
      persistedUser.anchor,
      { appended: persistedUser.appended },
    );
  }
  const assistantTranscript = turn.messages.find(
    (entry) => asOptionalRecord(entry.message)?.role === "assistant",
  );
  return {
    kind: "persisted",
    sessionEntry: turn.sessionEntry,
    ...(assistantTranscript ? { assistantTranscript } : {}),
  };
}

function hasSourceReplyTranscriptMirrors(result: EmbeddedAgentRunResult): boolean {
  return (
    result.payloads?.some(
      (payload) => getReplyPayloadMetadata(payload)?.sourceReplyTranscriptMirror,
    ) === true
  );
}

export function resolveCliTranscriptReplyText(result: EmbeddedAgentRunResult): string {
  // Neither command fallback nor repair should recreate an explicitly vetoed assistant write.
  if (result.meta.agentMeta?.cliUsageWrite === "blocked") {
    return "";
  }
  // Delivery owns the individual source-reply mirrors. Their joined visible text
  // is not another CLI answer, and private terminal output must stay private.
  if (hasSourceReplyTranscriptMirrors(result)) {
    return "";
  }
  const visibleText = result.meta.finalAssistantVisibleText?.trim();
  if (visibleText) {
    return visibleText;
  }

  return (result.payloads ?? [])
    .filter((payload) => !payload.isError && !payload.isReasoning)
    .map((payload) => payload.text?.trim() ?? "")
    .filter(Boolean)
    .join("\n\n");
}

export async function persistAcpTurnTranscript(
  params: TextTurnTranscriptContext & {
    prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
    userInput?: UserTurnInput;
    userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
    assistantIdempotencyKey?: string;
    expectedSessionId?: string;
    finalText: string;
    terminalOutcome: AgentRunTerminalOutcome;
  },
): Promise<PersistTextTurnTranscriptResult> {
  const outcome = classifyAgentRunTerminalOutcome(params.terminalOutcome);
  return await persistTextTurnTranscript({
    ...params,
    ...(params.userInput ? { userMessage: buildPersistedUserTurnMessage(params.userInput) } : {}),
    assistant: {
      api: "openai-responses",
      provider: "openclaw",
      model: "acp-runtime",
      stopReason: outcome === "success" ? "stop" : outcome === "failure" ? "error" : "aborted",
    },
  });
}

export async function persistCliTurnTranscript(
  params: TextTurnTranscriptContext & {
    userMessage?: PersistedUserTurnMessage;
    result: EmbeddedAgentRunResult;
    skipUserTurn?: boolean;
    skipAssistantTurn?: boolean;
  },
): Promise<PersistTextTurnTranscriptResult> {
  const { result, skipUserTurn: requestedSkipUserTurn, ...transcript } = params;
  const replyText = resolveCliTranscriptReplyText(result);
  const skipUserTurn = requestedSkipUserTurn === true;
  const agentMeta = result.meta.agentMeta;
  const usage = resolveCliTranscriptUsage(agentMeta?.lastCallUsage, agentMeta?.diagnosticUsage);
  const assistantUsageOnly = !agentMeta?.cliUsageWrite && hasSourceReplyTranscriptMirrors(result);

  return await persistTextTurnTranscript({
    ...transcript,
    body: skipUserTurn ? "" : transcript.body,
    transcriptBody: skipUserTurn ? undefined : transcript.transcriptBody,
    userMessage: skipUserTurn ? undefined : transcript.userMessage,
    finalText: replyText,
    // Mirrors carry no usage. Keep the whole-turn counters without another visible reply.
    assistantUsageOnly,
    assistantIdempotencyKey:
      assistantUsageOnly && params.runId ? cliUsageItemId(params.runId) : undefined,
    assistant: {
      api: "cli",
      provider: result.meta.agentMeta?.provider?.trim() ?? "cli",
      model: result.meta.agentMeta?.model?.trim() ?? "default",
      stopReason: "stop",
      // The marker is terminal for fallback scans: without it, readers could
      // skip this turn and revive an older cumulative usage record as fresh.
      usage:
        agentMeta?.cliUsageWrite === "recorded"
          ? { contextUsage: usage.contextUsage }
          : { ...usage, cost: agentMeta?.diagnosticUsage?.cost },
    },
  });
}
