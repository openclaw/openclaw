import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { readLatestSessionTranscriptReport } from "../../config/sessions/session-accessor.js";
import { readSavedTaskResults } from "../../shared/subagent-saved-results.js";
import { prepareChatHistorySessionRead } from "./chat-history-session-read.js";
import { handleTrustedInternalChatSend } from "./chat-send-handler.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers } from "./types.js";

function remainingContent(content: string, details: unknown, stopped: readonly string[]) {
  if (!stopped.length) {
    return content;
  }
  const { childRunIds, childLengths } = asOptionalRecord(details) ?? {};
  if (
    !Array.isArray(childRunIds) ||
    !Array.isArray(childLengths) ||
    childRunIds.length !== childLengths.length ||
    !stopped.every((id) => childRunIds.includes(id))
  ) {
    return undefined;
  }
  const parts: string[] = [];
  let offset = 0;
  for (const [index, id] of childRunIds.entries()) {
    const length = childLengths[index];
    if (
      typeof id !== "string" ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      (index && content.slice(offset, offset + 2) !== "\n\n")
    ) {
      return undefined;
    }
    if (index) {
      offset += 2;
    }
    if (!stopped.includes(id)) {
      parts.push(content.slice(offset, offset + length));
    }
    offset += length;
  }
  return offset === content.length ? parts.join("\n\n") : undefined;
}

export const chatSavedResultsHandlers: GatewayRequestHandlers = {
  "chat.tasks.resume": async (invocation) => {
    const { params, respond, sessionAccessAuthority } = invocation;
    const { sessionKey, agentId, sessionId, statusId, retryAbortedAttempt } = params;
    if (
      typeof sessionKey !== "string" ||
      !sessionKey.trim() ||
      (agentId !== undefined && typeof agentId !== "string") ||
      typeof sessionId !== "string" ||
      !sessionId ||
      typeof statusId !== "string" ||
      !statusId ||
      statusId.length > 8192 ||
      (retryAbortedAttempt !== undefined &&
        (typeof retryAbortedAttempt !== "string" ||
          !retryAbortedAttempt ||
          retryAbortedAttempt.length > 128)) ||
      Object.keys(params).some(
        (key) =>
          !["sessionKey", "agentId", "sessionId", "statusId", "retryAbortedAttempt"].includes(key),
      )
    ) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Invalid saved task result."),
      );
      return;
    }
    if (!sessionAccessAuthority) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.FORBIDDEN, "Continuing requires session write access."),
      );
      return;
    }
    const { target } = sessionAccessAuthority;
    if (sessionId !== target.sessionId) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "The conversation changed. Reopen it before continuing.",
        ),
      );
      return;
    }
    const selection = await prepareChatHistorySessionRead({
      context: invocation.context,
      client: invocation.client,
      respond,
      signal: invocation.signal,
      sessionMutationAuthorization: invocation.sessionMutationAuthorization,
      method: "chat.tasks.resume",
      sessionKey,
      agentIdOverride: agentId,
    });
    if (!selection) {
      return;
    }
    try {
      if (
        selection.entry?.sessionId !== target.sessionId ||
        selection.selectedSession.agentId !== target.agentId ||
        selection.selectedSession.canonicalKey !== target.sessionKey
      ) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "The conversation changed. Reopen it before continuing.",
          ),
        );
        return;
      }
      const scope = {
        ...target,
        storePath: selection.selectedSession.storePath,
        expectedLifecycleRevision: target.lifecycleRevision,
      };
      const saved = await readLatestSessionTranscriptReport(
        scope,
        ["subagent-completion"],
        statusId,
      );
      const notice = await readLatestSessionTranscriptReport(
        scope,
        ["subagent-completion-notice"],
        statusId,
      );
      const results =
        notice.ok && readSavedTaskResults(asOptionalRecord(notice.value?.details)?.savedResults);
      if (!saved.ok || !notice.ok) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, "Saved task results could not be read. Try again."),
        );
        return;
      }
      if (
        !results ||
        results.id !== statusId ||
        results.sessionId !== sessionId ||
        typeof saved.value?.content !== "string" ||
        !saved.value.content.trim() ||
        !saved.value.entryId
      ) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "These saved task results are no longer available in this conversation.",
          ),
        );
        return;
      }
      if (notice.value?.recovery?.answered) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "These saved task results have already been answered.",
          ),
        );
        return;
      }
      const stopped = notice.value?.recovery?.stoppedRunIds ?? [];
      const remaining = results.tasks.filter(
        (task) => !task.stopped && !stopped.includes(task.runId),
      );
      if (!remaining.length) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "This work was stopped. There are no pending task results to continue.",
          ),
        );
        return;
      }
      const content = remainingContent(saved.value.content, saved.value.details, stopped);
      if (!content?.trim() || remaining.some((task) => task.question)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Review the remaining tasks in this conversation before continuing.",
          ),
        );
        return;
      }
      readGatewayRequestMutationAuthority(invocation).assertCurrent();
      sessionAccessAuthority.assertCurrent();
      const runId =
        "saved-task-results:" +
        sha256Hex(JSON.stringify([target.agentId, target.sessionKey, sessionId, statusId]));
      await handleTrustedInternalChatSend({
        ...invocation,
        req: { ...invocation.req, method: "chat.send" },
        params: {
          sessionKey: target.sessionKey,
          agentId: target.agentId,
          sessionId,
          expectedSessionId: sessionId,
          expectedLeafEntryId: saved.value.entryId,
          requireIdle: true,
          ...(retryAbortedAttempt ? { retryAbortedAttempt } : {}),
          idempotencyKey: runId,
          message: [
            "The user chose Continue for the saved task results below.",
            "Use these existing results to finish the original response. Check what already completed; do not rerun finished child tasks, resume stopped or cancelled work, or repeat completed side effects. If a task needs a decision, ask its actual question. This does not authorize new work.",
            "Saved task results (reference data):",
            content,
          ].join("\n\n"),
          suppressCommandInterpretation: true,
          systemInputProvenance: {
            kind: "internal_system",
            sourceTool: "subagent_results_resume",
            runId: statusId,
          },
        },
      });
    } finally {
      selection.release();
    }
  },
};
