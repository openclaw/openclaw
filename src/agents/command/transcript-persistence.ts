import type { AcpRuntimeTurnUsage } from "@openclaw/acp-core/runtime/types";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { getReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import {
  patchSessionEntryCore,
  persistSessionTranscriptTurn,
  type TranscriptMessageAppendResult,
} from "../../config/sessions/session-accessor.js";
import { projectSessionUsageSnapshot } from "../../config/sessions/session-entry-usage.js";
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
  prepareModelPromptProjection,
  readModelPromptProjection,
} from "../../sessions/user-turn-transcript.message.js";
import {
  classifyAgentRunTerminalOutcome,
  type AgentRunTerminalOutcome,
} from "../agent-run-terminal-outcome.js";
import { cliUsageItemId } from "../cli-runner/assistant-identity.js";
import {
  buildCliTranscriptCounters,
  resolveCliTranscriptUsage,
  type CliTranscriptUsage,
} from "../cli-transcript-usage.js";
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
  const resolved = buildCliTranscriptCounters(usage);
  if (usage.cost) {
    Object.assign(resolved.cost, usage.cost);
  }
  return resolved;
}

async function persistTextTurnTranscript(
  params: PersistTextTurnTranscriptParams,
): Promise<PersistTextTurnTranscriptResult> {
  const promptText = params.transcriptBody ?? params.body;
  const replyText = params.skipAssistantTurn === true ? "" : params.finalText;
  const persistAssistantUsage =
    params.skipAssistantTurn !== true && params.assistantUsageOnly === true;
  let userMessage =
    params.userMessage ??
    (await params.userTurnTranscriptRecorder?.resolveMessage()) ??
    (promptText
      ? buildPersistedUserTurnMessage({
          text: promptText,
          timestamp: Date.now(),
          provenance: params.inputProvenance,
        })
      : undefined);
  if (
    userMessage &&
    !params.userTurnTranscriptRecorder &&
    userMessage.content !== params.body &&
    readModelPromptProjection(userMessage) === undefined
  ) {
    userMessage = prepareModelPromptProjection(userMessage, params.body) ?? userMessage;
  }
  if (!userMessage && !replyText && !persistAssistantUsage) {
    return { kind: "persisted", sessionEntry: params.sessionEntry };
  }
  const inputProvenance =
    params.inputProvenance ?? normalizeInputProvenance(userMessage?.provenance);

  const messages = [];
  if (userMessage) {
    messages.push({
      message: userMessage,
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
            privateCompletion: params.privateCompletion,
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
  if (result.meta.agentMeta?.cliUsageWrite === "blocked") {
    return "";
  }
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

/**
 * Tokens the ACP backend reported for one turn, shaped for the assistant row. Cost is left
 * out on purpose: the row is `openclaw/acp-runtime`, which has no price, so usage reports
 * count the turn's tokens and list its cost as unknown instead of showing a made-up $0.
 */
function resolveAcpTranscriptUsage(
  usage: AcpRuntimeTurnUsage | undefined,
): CliTranscriptUsage | undefined {
  if (!usage) {
    return undefined;
  }
  const {
    inputTokens: input,
    outputTokens: output,
    cachedReadTokens: cacheRead,
    cachedWriteTokens: cacheWrite,
    totalTokens,
  } = usage;
  const parts = [input, output, cacheRead, cacheWrite];
  if (totalTokens === undefined && parts.every((count) => count === undefined)) {
    return undefined;
  }
  // A counter the backend omitted stays absent: it is unknown, not a measured zero.
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    total: totalTokens ?? parts.reduce<number>((sum, count) => sum + (count ?? 0), 0),
  };
}

export async function persistAcpTurnTranscript(
  params: TextTurnTranscriptContext & {
    prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
    userInput?: UserTurnInput;
    /** Usage the backend reported for this turn; absent when it reported none. */
    turnUsage?: AcpRuntimeTurnUsage;
    userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
    assistantIdempotencyKey?: string;
    expectedSessionId?: string;
    finalText: string;
    terminalOutcome: AgentRunTerminalOutcome;
  },
): Promise<PersistTextTurnTranscriptResult> {
  const outcome = classifyAgentRunTerminalOutcome(params.terminalOutcome);
  const { turnUsage, ...transcript } = params;
  const usage = resolveAcpTranscriptUsage(turnUsage);
  const result = await persistTextTurnTranscript({
    ...transcript,
    ...(params.userInput ? { userMessage: buildPersistedUserTurnMessage(params.userInput) } : {}),
    assistant: {
      api: "openai-responses",
      provider: "openclaw",
      model: "acp-runtime",
      stopReason: outcome === "success" ? "stop" : outcome === "failure" ? "error" : "aborted",
      ...(usage ? { usage } : {}),
    },
  });
  if (usage && result.kind === "persisted" && result.assistantTranscript?.appended) {
    await publishAcpSessionUsageSnapshot({ ...params, usage });
  }
  return result;
}

/**
 * Session lists read the token counters on the session entry, not the transcript, so the same
 * turn usage goes through the existing snapshot reducer. Only the usage fields change: the
 * model, context size and run state of the child stay as the ACP turn left them. A turn that was
 * already recorded (a retry) does not write again, so an older retry cannot overwrite a newer turn.
 */
async function publishAcpSessionUsageSnapshot(
  params: TextTurnTranscriptContext & { usage: CliTranscriptUsage },
): Promise<void> {
  if (!params.storePath) {
    return;
  }
  const { input, output, cacheRead, cacheWrite, total } = params.usage;
  const snapshot = {
    // The backend reported this turn, so a turn that used nothing still replaces the last one.
    ...projectSessionUsageSnapshot(
      { input, output, cacheRead, cacheWrite, total, usageReport: { state: "available" } },
      undefined,
    ),
    // The reducer writes 0 for a missing counter; an omitted one is cleared instead.
    inputTokens: input,
    outputTokens: output,
    cacheRead,
    cacheWrite,
  };
  await patchSessionEntryCore(
    { agentId: params.sessionAgentId, storePath: params.storePath, sessionKey: params.sessionKey },
    (currentEntry, context) =>
      context.existingEntry && currentEntry.sessionId === params.sessionId ? snapshot : null,
    {
      workerGuard: {},
      preserveActivity: true,
      onCommitted: (committed) => {
        if (params.sessionStore) {
          params.sessionStore[params.sessionKey] = committed;
        }
      },
    },
  );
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
    assistantUsageOnly,
    assistantIdempotencyKey:
      assistantUsageOnly && params.runId ? cliUsageItemId(params.runId) : undefined,
    assistant: {
      api: "cli",
      provider: result.meta.agentMeta?.provider?.trim() ?? "cli",
      model: result.meta.agentMeta?.model?.trim() ?? "default",
      stopReason: "stop",
      usage:
        agentMeta?.cliUsageWrite === "recorded"
          ? { contextUsage: usage.contextUsage }
          : { ...usage, cost: agentMeta?.diagnosticUsage?.cost },
    },
  });
}
