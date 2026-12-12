import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import type { SessionTranscriptRuntimeTarget } from "../../../config/sessions/session-accessor.js";
import { withSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { resolveSessionStorePathForScope } from "../../../config/sessions/session-store-path.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import {
  getGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import type { SubagentRunOutcome } from "../subagent-run-outcome.types.js";
import { resolveSubagentChildSessionOwner } from "./subagent-child-session-owner.js";
import { capFrozenResultText } from "./subagent-registry-helpers.js";
import type { SubagentLifecycleCommonContext } from "./subagent-registry-lifecycle-context.js";
import { getCurrentSubagentRunOwner } from "./subagent-registry-memory.js";
import { resolveYieldedRunContinuation } from "./subagent-registry-run-pause.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";

export const captureSubagentRunResult = async (
  context: SubagentLifecycleCommonContext,
  entry: SubagentRunRecord,
  outcome: SubagentRunOutcome,
  assertCurrent: () => void,
) => {
  const params = context.options;
  const result = (resultText: string | null) => ({
    resultText,
    capturedAt: Date.now(),
    outcome,
    transcriptTarget: entry.execution.transcriptTarget,
  });
  const currentResult = entry.completion?.resultText;
  if (currentResult !== undefined && !(entry.killReconciliation && !currentResult?.trim())) {
    return result(currentResult);
  }
  if (outcome.status === "error") {
    return result(null);
  }
  const isOwnerCurrent = () => {
    const current = getCurrentSubagentRunOwner(params.runs, entry);
    // A yield pauses capture only while a continuation could still extend the transcript.
    return (
      current !== undefined &&
      (!isSubagentPausedByYield(current) ||
        resolveYieldedRunContinuation(current).state === "unreachable") &&
      !context.newerGenerationOwnsSession(current)
    );
  };
  const assertCaptureCurrent = () => {
    assertCurrent();
    if (!isOwnerCurrent()) {
      throw new Error("Subagent completion capture lost its original owner");
    }
  };
  let resultText: string | null;
  try {
    const transcriptTarget = entry.execution.transcriptTarget;
    const agentId =
      transcriptTarget?.agentId ??
      resolveSubagentChildSessionOwner(entry, params.getRuntimeConfig()).agentId;
    const sessionKey = transcriptTarget?.sessionKey ?? entry.childSessionKey;
    const configuredStorePath = agentId
      ? (transcriptTarget?.storePath ??
        resolveSessionStorePathCore(params.getRuntimeConfig().session?.store, { agentId }))
      : undefined;
    const storePath = configuredStorePath
      ? resolveSessionStorePathForScope({
          agentId,
          sessionKey,
          storePath: configuredStorePath,
        })
      : undefined;
    const capture = async (sessionId: string | undefined) => {
      assertCaptureCurrent();
      const sessionTarget: SessionTranscriptRuntimeTarget | undefined =
        agentId && sessionId && storePath
          ? { agentId, sessionId, sessionKey, storePath }
          : undefined;
      const capturedReply = await withPluginRuntimeGatewayContextResolver(
        getGatewayContextResolver(entry),
        () =>
          params.captureSubagentCompletionReply(entry.childSessionKey, {
            waitForReply: entry.expectsCompletionMessage === true,
            outcome,
            ...(sessionTarget ? { sessionTarget } : {}),
            // Only unreachable yielded collectors need a historical execution window.
            ...(entry.collect === true && isSubagentPausedByYield(entry)
              ? {
                  completedCollectorTurn: {
                    startedAt: outcome.startedAt ?? entry.execution.startedAt ?? entry.createdAt,
                    endedAt: outcome.endedAt ?? entry.execution.endedAt ?? Number.NaN,
                  },
                }
              : {}),
          }),
      );
      assertCaptureCurrent();
      return capturedReply;
    };
    const captured =
      !transcriptTarget?.sessionId && agentId && storePath
        ? await withSessionEntryReadOnlyInWorker(
            { agentId, sessionKey, storePath },
            assertCaptureCurrent,
            async (read, reader) => {
              if (!read.ok) {
                throw read.error;
              }
              reader.assertCurrent();
              return capture(read.value?.sessionId);
            },
          )
        : await capture(transcriptTarget?.sessionId);
    resultText = captured?.trim() ? capFrozenResultText(captured) : null;
  } catch (error) {
    if (hasSqliteWorkerOutcomeUnknown(error)) {
      throw error;
    }
    if (!isOwnerCurrent()) {
      return undefined;
    }
    assertCurrent();
    resultText = null;
  }
  if (!isOwnerCurrent()) {
    return undefined;
  }
  assertCurrent();
  return result(resultText);
};
