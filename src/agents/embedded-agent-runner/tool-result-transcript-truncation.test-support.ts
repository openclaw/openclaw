import { iterateSessionContextEntries } from "../../../packages/agent-core/src/harness/session/session.js";
import { emitTranscriptUpdate } from "../../config/sessions/session-accessor.transcript.js";
import { createDedupeCache } from "../../infra/dedupe.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { SessionManager } from "../sessions/index.js";
import { log } from "./logger.js";
import type { ToolResultPromptProjectionState } from "./session-prompt-state.js";
import {
  buildToolResultReplacementPlan,
  projectToolResultMessages,
  reconcileToolResultPromptProjectionState,
  resolveToolResultBudgets,
} from "./tool-result-truncation.js";
import { rewriteTranscriptEntriesInSessionManager } from "./transcript-rewrite.js";

const TOOL_RESULT_WARNING_DEDUPE_LIMIT = 1_024;
export const toolResultWarningDedupe = {
  sessionRecovery: createDedupeCache({ ttlMs: 0, maxSize: TOOL_RESULT_WARNING_DEDUPE_LIMIT }),
};

export async function truncateOversizedToolResultsInSessionManager(params: {
  sessionManager: SessionManager;
  contextWindowTokens: number;
  maxCharsOverride?: number;
  aggregateMaxCharsOverride?: number;
  protectTrailingToolResults?: boolean;
  preserveSentToolResults?: boolean;
  projectionState?: ToolResultPromptProjectionState;
  sessionFile?: string;
  sessionId?: string;
  sessionKey?: string;
  agentId?: string;
  storePath?: string;
}): Promise<{ truncated: boolean; truncatedCount: number; reason?: string }> {
  try {
    const { sessionManager, contextWindowTokens } = params;
    const contextEntries = Array.from(
      iterateSessionContextEntries(sessionManager.getBranch()),
      ({ entry }) => entry,
    );

    if (contextEntries.length === 0) {
      return { truncated: false, truncatedCount: 0, reason: "empty session" };
    }

    const branch = contextEntries.filter((entry) => entry.type === "message");
    const messages = branch.map((entry) => entry.message);
    const projected = params.projectionState
      ? projectToolResultMessages({
          messages,
          projectionState: params.projectionState,
          recovering: true,
        }).messages
      : messages;
    const { maxChars, aggregateBudgetChars } = resolveToolResultBudgets(params);
    const plan = buildToolResultReplacementPlan({
      ...params,
      messages: projected,
      maxChars,
      aggregateBudgetChars,
    });
    const replacements = branch.flatMap((entry, index) => {
      if (params.preserveSentToolResults && !plan.changedIndices.has(index)) {
        return [];
      }
      const message = plan.messages[index]!;
      return entry.message === message || JSON.stringify(entry.message) === JSON.stringify(message)
        ? []
        : [{ entryId: entry.id, message }];
    });
    if (replacements.length === 0) {
      return {
        truncated: false,
        truncatedCount: 0,
        reason: "no oversized or aggregate tool results",
      };
    }
    const rewriteResult = await rewriteTranscriptEntriesInSessionManager({
      sessionManager,
      replacements,
    });
    if (rewriteResult.changed && params.projectionState) {
      reconcileToolResultPromptProjectionState(
        sessionManager.buildSessionContext().messages,
        params.projectionState,
      );
    }
    const target =
      sessionManager.getSessionTarget() ??
      (params.sessionId && params.sessionKey && params.agentId && params.storePath
        ? {
            agentId: params.agentId,
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
            storePath: params.storePath,
          }
        : undefined);
    if (rewriteResult.changed && (params.sessionFile || target)) {
      emitTranscriptUpdate({
        ...(params.sessionFile ? { sessionFile: params.sessionFile } : {}),
        ...(target
          ? { target }
          : {
              sessionKey: params.sessionKey,
              ...(params.agentId ? { agentId: params.agentId } : {}),
            }),
      });
    }

    const sessionLogKey = params.sessionKey ?? params.sessionId ?? "unknown";
    const message =
      `[tool-result-truncation] Truncated ${rewriteResult.rewrittenEntries} tool result(s) in session ` +
      `(contextWindow=${contextWindowTokens} maxChars=${maxChars} ` +
      `aggregateBudgetChars=${aggregateBudgetChars} ` +
      `oversized=${plan.oversizedReplacementCount} aggregate=${plan.aggregateReplacementCount}) ` +
      `sessionKey=${sessionLogKey}`;
    if (
      plan.aggregateReplacementCount <= 0 ||
      toolResultWarningDedupe.sessionRecovery.check(sessionLogKey)
    ) {
      log.info(message);
    } else {
      log.warn(
        `${message}; aggregate tool-result pressure detected; consider /compact or /new if pressure persists`,
      );
    }

    return {
      truncated: rewriteResult.changed,
      truncatedCount: rewriteResult.rewrittenEntries,
      reason: rewriteResult.reason,
    };
  } catch (err) {
    const errMsg = formatErrorMessage(err);
    log.warn(`[tool-result-truncation] Failed to truncate: ${errMsg}`);
    return { truncated: false, truncatedCount: 0, reason: errMsg };
  }
}
