import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalObjectRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { isIncognitoSessionKey } from "../../../routing/session-key.js";
import { readTerminalSourceReplyDeliveryMirror } from "../../../shared/chat-message-content.js";
import {
  parseInlineDirectives,
  stripInlineDirectiveTagsForDelivery,
} from "../../../utils/directive-tags.js";
import { prepareTerminalAssistantReply } from "../../assistant-terminal-reply.js";
import { extractStoredAssistantText } from "../../tools/chat-history-text.js";
import {
  readJoinedSubagentReplyText,
  resolveSubagentCompletionResultText,
} from "../completion/subagent-completion-result.js";
import { resolveSubagentChildAgentId } from "../registry/subagent-child-owner-match.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { isSameSubagentRunOwner } from "../registry/subagent-run-generation.js";
import { withSubagentSessionSource } from "../spawn/subagent-session-source.js";

type OutputRuntime = typeof import("./subagent-announce.runtime.js");
type SubagentAnnounceResultDeps = Pick<
  OutputRuntime,
  "getRuntimeConfig" | "readSubagentSessionEntry" | "resolveSessionStorePathCore"
> & {
  readSubagentRun: (runId: string) => SubagentRunRecord | undefined;
  findTranscriptEvent: typeof import("../../../config/sessions/session-accessor.js").findTranscriptEvent;
  findSessionTranscriptArchiveEventReadOnly: typeof import("../../../config/sessions/session-history.js").findSessionTranscriptArchiveEventReadOnly;
};

export type PreparedAnnounceResult = {
  text: string | undefined;
  turnTainted?: true;
  isCurrent: () => boolean;
};

type SubagentFinalAnswerDeps = Omit<SubagentAnnounceResultDeps, "readSubagentRun">;

class SubagentAnnouncePreparationConflictError extends Error {
  override name = "SubagentAnnouncePreparationConflictError";
}

export async function readSubagentRunAnnounceResultUsing(
  observed: SubagentRunRecord,
  deps: SubagentAnnounceResultDeps,
): Promise<PreparedAnnounceResult> {
  const child = deps.readSubagentRun(observed.runId);
  if (!child || !isSameSubagentRunOwner(child, observed)) {
    throw new SubagentAnnouncePreparationConflictError(
      "The completed child run's owner changed before announcement.",
    );
  }
  const isCurrent = () => {
    const current = deps.readSubagentRun(child.runId);
    return (
      isSameSubagentRunOwner(current, child) &&
      current?.endedReason === child.endedReason &&
      current?.execution.outcome?.status === child.execution.outcome?.status
    );
  };
  const terminalReply = child.completion?.terminalReply;
  const capturedResult = resolveSubagentCompletionResultText(child);
  const joinedResult = readJoinedSubagentReplyText(child.completion);
  if (
    !capturedResult ||
    joinedResult ||
    terminalReply?.disposition !== "visible" ||
    child.execution.outcome?.status !== "ok"
  ) {
    const unverified = capturedResult && (!terminalReply || joinedResult);
    return { text: capturedResult, ...(unverified ? { turnTainted: true } : {}), isCurrent };
  }
  if (!resolveSubagentChildAgentId(child)) {
    return { text: capturedResult, isCurrent };
  }
  const answer = await readSubagentRunFinalAnswerUsing(child, deps, () => {
    if (!isCurrent()) {
      throw new SubagentAnnouncePreparationConflictError(
        "The completed child run's transcript identity changed during announcement.",
      );
    }
  });
  if (!answer) {
    return {
      text: `[truncated-by-retention: complete child answer unavailable]\n${terminalReply.text}`,
      isCurrent,
    };
  }
  return { text: answer.text, turnTainted: answer.turnTainted, isCurrent };
}

export async function readSubagentRunFinalAnswerUsing(
  child: SubagentRunRecord,
  deps: SubagentFinalAnswerDeps,
  assertCurrent?: () => void,
): Promise<{ text: string; completedAt?: number; turnTainted?: true } | undefined> {
  const runId = child.runId;
  const childAgentId = resolveSubagentChildAgentId(child);
  if (!childAgentId) {
    return undefined;
  }
  const target = child.execution.transcriptTarget;
  const agentId = target?.agentId ?? childAgentId;
  const storePath =
    target?.storePath ??
    deps.resolveSessionStorePathCore(deps.getRuntimeConfig().session?.store, { agentId });
  const sessionKey = target?.sessionKey ?? child.childSessionKey;
  return withSubagentSessionSource({ agentId, storePath, sessionKey }, async (source) => {
    const sourcePath = source?.path ?? storePath;
    const sessionId =
      target?.sessionId ??
      (await deps.readSubagentSessionEntry(sourcePath, sessionKey, agentId))?.sessionId;
    const scope = { agentId, storePath: sourcePath, sessionKey };
    const found =
      sessionId && (source || !isIncognitoSessionKey(sessionKey))
        ? await deps.findTranscriptEvent(
            { ...scope, sessionId },
            { kind: "visible-final", runId },
            undefined,
            "subagent-final-answer",
          )
        : undefined;
    let event: unknown = found?.event;
    if (!event && !isIncognitoSessionKey(sessionKey)) {
      event = (await deps.findSessionTranscriptArchiveEventReadOnly({ ...scope, sessionId }, runId))
        ?.event;
    }
    assertCurrent?.();
    const message = isRecord(event) ? asOptionalObjectRecord(event.message) : undefined;
    const answer =
      message?.display === true || readTerminalSourceReplyDeliveryMirror(message)
        ? extractStoredAssistantText(message)
        : stripInlineDirectiveTagsForDelivery(
            parseInlineDirectives(
              prepareTerminalAssistantReply(
                message && {
                  content: typeof message.text === "string" ? message.text : message.content,
                  stopReason: message.stopReason,
                  phase: message.phase,
                },
              ).text,
            ).text,
          ).text;
    const metadata = asOptionalObjectRecord(message?.["__openclaw"]);
    return answer
      ? {
          text: answer,
          ...(metadata?.turnTainted === true ? { turnTainted: true as const } : {}),
          completedAt:
            message?.stopReason === "stop" && metadata?.runTerminal === true
              ? asFiniteNumber(message.timestamp)
              : undefined,
        }
      : undefined;
  });
}
