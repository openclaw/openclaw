import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import type { SessionTranscriptRuntimeTarget } from "../../../config/sessions/session-accessor.js";
import { withSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { resolveSessionStorePathForScope } from "../../../config/sessions/session-store-path.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import {
  getGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { extractTextFromChatContent } from "../../../shared/chat-content.js";
import {
  buildAnnounceIdFromChildRun,
  buildAnnounceIdempotencyKey,
} from "../../announce-idempotency.js";
import { normalizeMessageToolIdempotencyKeyPart } from "../../tools/message-tool-idempotency.js";
import type { SubagentAnnounceDeliveryResult } from "../announce/subagent-announce-dispatch.js";
import type { SubagentRunOutcome } from "../subagent-run-outcome.types.js";
import { resolveSubagentChildSessionOwner } from "./subagent-child-session-owner.js";
import {
  ensureDeliveryState,
  recordPrivateConsumption,
  recordRequesterHandoff,
} from "./subagent-delivery-state.js";
import { capFrozenResultText } from "./subagent-registry-helpers.js";
import type {
  SubagentLifecycleCommonContext,
  SubagentLifecycleOptions,
} from "./subagent-registry-lifecycle-context.js";
import {
  getCurrentSubagentRunOwner,
  getSubagentRequesterRunCandidates,
} from "./subagent-registry-memory.js";
import { resolveYieldedRunContinuation } from "./subagent-registry-run-pause.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield, hasRequesterTurn } from "./subagent-requester-turn-custody.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";
import { hasSubagentRunEnded } from "./subagent-run-liveness.js";

const DELIVERY_MIRROR_HISTORY_MAX_CHARS = 128 * 1024;

export const formatAnnounceDeliveryError = (delivery: SubagentAnnounceDeliveryResult): string => {
  const errors = [
    delivery.error,
    delivery.reason,
    ...(delivery.phases ?? []).map((phase) =>
      phase.error && phase.error.trim() !== delivery.error?.trim()
        ? `${phase.phase}: ${phase.error}`
        : undefined,
    ),
  ]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  return errors.length > 0
    ? uniqueStrings(errors).join("; ")
    : `delivery path ${delivery.path} did not complete`;
};

export const recordAnnounceDeliveryResult = (
  entry: SubagentRunRecord,
  delivery: SubagentAnnounceDeliveryResult,
  runs: ReadonlyMap<string, SubagentRunRecord>,
) => {
  const deliveryState = ensureDeliveryState(entry);
  if (typeof delivery.enqueuedAt === "number") {
    deliveryState.enqueuedAt ??= delivery.enqueuedAt;
  }
  if (!delivery.delivered && delivery.path === "none") {
    deliveryState.lastDropReason = "sink_unavailable";
  }
  if (delivery.delivered) {
    deliveryState.deliveredAt =
      typeof delivery.deliveredAt === "number" ? delivery.deliveredAt : Date.now();
    deliveryState.lastDropReason = undefined;
    recordPrivateConsumption(entry, delivery.requesterVisibleFinalDelivered);
    const requesterTurnRunId = entry.requesterTurnRunId?.trim();
    if (
      delivery.path === "direct" &&
      delivery.requesterVisibleFinalDelivered &&
      requesterTurnRunId
    ) {
      const siblings = [
        ...getSubagentRequesterRunCandidates(runs, entry.requesterSessionKey),
      ].filter(
        (sibling) =>
          hasRequesterTurn(sibling, requesterTurnRunId) &&
          sibling.expectsCompletionMessage === true,
      );
      if (
        siblings.some((sibling) => isSameSubagentRunOwner(sibling, entry)) &&
        siblings.every(
          (sibling) =>
            sibling.execution.status === "terminal" &&
            hasSubagentRunEnded(sibling) &&
            (isSameSubagentRunOwner(sibling, entry) || sibling.delivery?.status === "delivered"),
        )
      ) {
        deliveryState.requesterVisibleFinal = {
          requesterTurnRunId,
          batchRunIds: siblings.map((sibling) => sibling.runId).toSorted(),
        };
      }
    }
  }
  deliveryState.disposition = delivery.delivered
    ? "delivered"
    : delivery.path === "queued"
      ? "session_queued"
      : undefined;
  if (delivery.reason === "completion_handoff_pending") {
    recordRequesterHandoff(entry);
  }
};

const readRequesterDeliveryMirrors = async (
  params: SubagentLifecycleOptions,
  entry: SubagentRunRecord,
): Promise<Record<string, unknown>[]> => {
  try {
    const history = await withPluginRuntimeGatewayContextResolver(
      getGatewayContextResolver(entry),
      () =>
        params.callGateway<{
          messages?: unknown[];
        }>({
          method: "chat.history",
          params: {
            sessionKey: entry.requesterSessionKey,
            agentId: entry.requesterAgentId,
            limit: 25,
            maxChars: DELIVERY_MIRROR_HISTORY_MAX_CHARS,
          },
          timeoutMs: 5_000,
        }),
    );
    return (history.messages ?? [])
      .filter(isRecord)
      .filter(
        (record) =>
          record.role === "assistant" &&
          record.provider === "openclaw" &&
          (record.model === "delivery-mirror" || record.model === "automation-result"),
      );
  } catch {
    return [];
  }
};

/** A restart drops the turn's delivery result, but its sends stay mirrored under its run ID. */
export const hasMirroredRequesterFinal = async (
  params: SubagentLifecycleOptions,
  entry: SubagentRunRecord,
): Promise<boolean> => {
  const receipt = entry.delivery?.requesterDelivery;
  const runId =
    receipt?.state === "consumed" ? normalizeMessageToolIdempotencyKeyPart(receipt.runId) : null;
  if (!runId) {
    return false;
  }
  return (await readRequesterDeliveryMirrors(params, entry)).some(
    (record) =>
      typeof record.idempotencyKey === "string" &&
      record.idempotencyKey.startsWith(`${runId}:message-tool:`) &&
      // Only an interim send is marked false.
      (!isRecord(record.openclawDeliveryMirror) || record.openclawDeliveryMirror.final !== false),
  );
};

export const hasPriorRequesterDeliveryMirror = async (
  params: SubagentLifecycleOptions,
  entry: SubagentRunRecord,
): Promise<number | undefined> => {
  const expectedText = extractTextFromChatContent(entry.completion?.resultText, { joinWith: "" });
  if (
    entry.completionTarget === "parent" ||
    entry.expectsCompletionMessage !== true ||
    expectedText == null
  ) {
    return undefined;
  }
  const mirrorNotBefore = entry.execution.startedAt ?? entry.createdAt;
  const mirrorNotAfter = Date.now() + 30_000;
  const expectedIdempotencyKey = buildAnnounceIdempotencyKey(
    buildAnnounceIdFromChildRun({
      childSessionKey: entry.childSessionKey,
      childRunId: entry.runId,
    }),
  );
  const isExpectedMirrorIdempotencyKey = (value: unknown): boolean =>
    typeof value === "string" &&
    (value === expectedIdempotencyKey ||
      value.startsWith(`outbound-delivery:${expectedIdempotencyKey}:`) ||
      value.startsWith(`${expectedIdempotencyKey}:internal-source-reply:`) ||
      value.startsWith(`${expectedIdempotencyKey}:message-tool:internal-source-reply:`) ||
      value.startsWith(`${entry.runId}:message-tool:`) ||
      value.startsWith(`${entry.runId}:internal-source-reply:`));
  const mirror = (await readRequesterDeliveryMirrors(params, entry)).find(
    ({ timestamp, idempotencyKey, content }) =>
      typeof timestamp === "number" &&
      Number.isFinite(timestamp) &&
      timestamp >= mirrorNotBefore &&
      timestamp <= mirrorNotAfter &&
      isExpectedMirrorIdempotencyKey(idempotencyKey) &&
      extractTextFromChatContent(content, { joinWith: "" }) === expectedText,
  );
  return typeof mirror?.timestamp === "number" ? mirror.timestamp : undefined;
};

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
