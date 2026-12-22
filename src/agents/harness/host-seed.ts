import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { IMAGE_BLOCK_TOKENS } from "../../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import { parseCompactionDetails } from "../../../packages/agent-core/src/harness/compaction/compaction-details.js";
import { estimateTokens } from "../../../packages/agent-core/src/harness/compaction/compaction.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { persistCompactionBoundaryWithSessionEntryAsync } from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionTranscriptContextSnapshot } from "../../config/sessions/session-history-read.types.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import { boundContextEngineAssembly } from "../../context-engine/bounded-context.js";
import {
  BOUNDED_CONTEXT_NOTICE,
  resolveMaxActiveTranscriptBytes,
} from "../../context-engine/transcript-byte-limit.js";
import type { ContextEngineRuntimeContext } from "../../context-engine/types.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { requireCompactionWriterEntry } from "../embedded-agent-runner/compaction-successor.js";
import { log } from "../embedded-agent-runner/logger.js";
import { attachCompactionAccountingRecorder } from "../embedded-agent-runner/run/compaction-accounting-bridge.js";
import type { EmbeddedRunAttemptInternalParams } from "../embedded-agent-runner/run/internal-params.js";
import {
  HISTORY_RECOVERY_CONTEXT,
  HISTORY_RECOVERY_CONTEXT_KEY,
  HISTORY_RECOVERY_GUIDANCE,
  hasHistoryRecoveryTools,
} from "../sessions/compaction/history-recovery.js";
import { createCompactionRequestBudget } from "../sessions/compaction/request-budget.js";
import { readSessionManagerContextAsync } from "../sessions/session-manager-incognito.js";
import type {
  AgentHarnessHostCapabilities,
  AgentHarnessContextMedia,
  AgentHarnessContextMediaRequest,
} from "./host-capability-types.js";

type SeedSourceScope = <T>(run: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

function combineSignals(first?: AbortSignal, second?: AbortSignal) {
  return first && second ? AbortSignal.any([first, second]) : (first ?? second);
}

export function bindBoundedSeed(
  input: Partial<EmbeddedRunAttemptInternalParams>,
  assertActive: () => void,
  withSource: SeedSourceScope,
  hostSignal?: AbortSignal,
  media?: { capabilities: Pick<AgentHarnessHostCapabilities, "prepareContextMedia"> },
): Pick<AgentHarnessHostCapabilities, "prepareBoundedSeed" | "prepareContextMedia"> | undefined {
  const { config, workspaceDir, contextEngine } = input;
  const target = input.preparedSessionTarget?.target ?? input.sessionTarget;
  const { agentId, sessionId, sessionKey, storePath } = target ?? {};
  const maxBytes = resolveMaxActiveTranscriptBytes(config);
  if (
    !target ||
    !agentId ||
    !sessionId ||
    !sessionKey ||
    !storePath ||
    !workspaceDir ||
    maxBytes === undefined ||
    (contextEngine && contextEngine.info.id !== "legacy")
  ) {
    return undefined;
  }
  const hostTokenBudget =
    floorPositiveFiniteNumber(input.contextTokenBudget) || DEFAULT_CONTEXT_TOKENS;
  const sessionTarget = { ...target, agentId, sessionId, sessionKey, storePath };
  const attempt = {
    ...input,
    sessionTarget,
    abortSignal: combineSignals(hostSignal, input.abortSignal),
  };
  const prepareMedia = media?.capabilities.prepareContextMedia;
  const preparedMedia = new WeakMap<AgentMessage, AgentHarnessContextMedia>();
  const guidanceBytes =
    Buffer.byteLength(
      JSON.stringify({ [HISTORY_RECOVERY_CONTEXT_KEY]: HISTORY_RECOVERY_CONTEXT }),
    ) +
    2 * HISTORY_RECOVERY_CONTEXT_KEY.length +
    16;
  const guidanceTokens =
    estimateTokens({ role: "user", content: HISTORY_RECOVERY_GUIDANCE, timestamp: 0 }) + 32;
  const assertSource = () => {
    assertActive();
    attempt.abortSignal?.throwIfAborted();
    attempt.preparedSessionTarget?.assertCurrent();
  };
  const prepare: NonNullable<AgentHarnessHostCapabilities["prepareBoundedSeed"]> = async ({
    assertCurrent,
    signal: callerSignal,
    tokenBudget: requestedTokenBudget,
    availableTools,
    onRecoveryGuidance,
  }) => {
    const signal = combineSignals(callerSignal, attempt.abortSignal);
    const assert = () => {
      signal?.throwIfAborted();
      assertSource();
      assertCurrent();
    };
    const emitCompactionProgress = async (data: {
      phase: "start" | "end" | "context_bounded";
      message?: string;
      completed?: boolean;
      qualityDegraded?: true;
      summaryRefused?: true;
    }) => {
      assert();
      if (attempt.runId) {
        emitAgentEvent({ runId: attempt.runId, sessionKey, stream: "compaction", data });
      }
      try {
        await attempt.onAgentEvent?.({ stream: "compaction", data });
      } catch (error) {
        log.warn(`bounded seed observer failed: ${formatErrorMessage(error)}`);
      }
      assert();
    };
    assert();
    const admission = attempt.userTurnTranscriptRecorder?.getAdmissionReceipt();
    const requested = floorPositiveFiniteNumber(requestedTokenBudget);
    const tokenBudget = requested && requested < hostTokenBudget ? requested : hostTokenBudget;
    const maxSeedBytes = Math.min(maxBytes, tokenBudget * 4);
    const admittedKey =
      admission?.idempotencyKey ?? attempt.userTurnTranscriptRecorder?.message?.idempotencyKey;
    const isAdmittedUser = (message: AgentMessage) =>
      message.role === "user" &&
      Boolean(admittedKey) &&
      Reflect.get(message, "idempotencyKey") === admittedKey;
    const refresh = attempt.pluginRuntimeRefreshMessages;
    const handoff =
      refresh || attempt.continuation
        ? [...(refresh ?? []), ...(attempt.continuation?.messages ?? [])]
        : undefined;
    let activeCount = 0;
    let cut = 0;
    let retainedInputTokens = 0;
    let retainedHistoryTokens = 0;
    let guidanceSource: "bounded" | "checkpoint" | undefined;
    const read = async () => {
      const snapshot = await readSessionManagerContextAsync(
        sessionTarget,
        (items, _header, facts) => {
          if (!facts) {
            throw new Error("Native seed read did not return its selection facts");
          }
          return { messages: Array.from(items), facts };
        },
        {
          signal,
          seed: {
            maxBytes: maxSeedBytes,
            tokenBudget,
            admittedKey,
            beforeAdmittedUser: Boolean(handoff),
          },
        },
      );
      assert();
      const { messages: history, facts: seedFacts } = snapshot;
      retainedInputTokens = seedFacts.retainedInputTokens;
      if (handoff) {
        const active = [
          ...(refresh && seedFacts.admittedUser && !handoff.some(isAdmittedUser)
            ? [seedFacts.admittedUser]
            : []),
          ...handoff,
        ];
        activeCount = active.length;
        return { messages: [...history, ...active], facts: seedFacts };
      }
      return snapshot;
    };
    const select = async (
      messages: AgentMessage[],
      seedFacts: NonNullable<SessionTranscriptContextSnapshot["seed"]>,
    ) => {
      guidanceSource = undefined;
      cut = seedFacts.omittedCount;
      const history = activeCount ? messages.slice(0, -activeCount) : messages;
      const active = activeCount ? messages.slice(-activeCount) : [];
      const bounded = { messages: history, estimatedTokens: 0 };
      if (!cut && !prepareMedia && !activeCount) {
        return history;
      }
      const additionalBytes = new Map<AgentMessage, number>();
      if (prepareMedia) {
        for (const message of activeCount ? [...bounded.messages, ...active] : bounded.messages) {
          if (message.role !== "user" && message.role !== "assistant") {
            continue;
          }
          const prepared = await prepareMedia({ message, maxChars: tokenBudget * 4 });
          assert();
          preparedMedia.set(message, prepared);
          additionalBytes.set(
            message,
            Buffer.byteLength(prepared.text ?? "", "utf8") +
              (prepared.text ? 2 : 0) +
              prepared.images.reduce(
                (bytes, image) =>
                  bytes +
                  Math.max(
                    IMAGE_BLOCK_TOKENS * 4,
                    Buffer.byteLength(JSON.stringify(image), "utf8"),
                  ),
                0,
              ),
          );
        }
      }
      const activeTokens = active.reduce(
        (sum, message) =>
          sum + estimateTokens(message) + Math.ceil((additionalBytes.get(message) ?? 0) / 4),
        0,
      );
      if (activeTokens > tokenBudget) {
        throw new Error("Active native continuation exceeds the history delivery allowance");
      }
      let remainingTokens = tokenBudget - activeTokens;
      let bytes = Math.min(maxBytes, remainingTokens * 4);
      const boundHistory = () =>
        boundContextEngineAssembly(bounded, bytes, remainingTokens, additionalBytes).messages;
      let retained = boundHistory();
      cut = seedFacts.omittedCount + history.length - retained.length;
      if (cut) {
        const notice: AgentMessage = {
          role: "user",
          content: BOUNDED_CONTEXT_NOTICE,
          timestamp: 0,
        };
        remainingTokens -= estimateTokens(notice);
        bytes = Math.min(
          maxBytes - Buffer.byteLength(JSON.stringify(notice)) - 1,
          remainingTokens * 4,
        );
        if (bytes < 2) {
          throw new Error("Native history allowance cannot fit its omission notice");
        }
        retainedHistoryTokens = Math.floor(bytes / 4);
        const summary =
          seedFacts.summary ?? history.findLast((message) => message.role === "compactionSummary");
        const summaryBytes = summary ? Buffer.byteLength(JSON.stringify(summary)) + 1 : 0;
        const summaryTokens = summary ? estimateTokens(summary) : 0;
        const prefix =
          summary && summaryBytes + 2 <= bytes && summaryTokens <= remainingTokens ? [summary] : [];
        bytes -= prefix.length ? summaryBytes : 0;
        remainingTokens -= prefix.length ? summaryTokens : 0;
        if (prefix.length) {
          bounded.messages = bounded.messages.filter((message) => message !== summary);
        }
        retained = boundHistory();
        cut = seedFacts.omittedCount + history.length - retained.length;
        if (hasHistoryRecoveryTools(availableTools)) {
          const extraBytes = guidanceBytes;
          const extraTokens = guidanceTokens;
          const candidateBytes = bytes - extraBytes;
          const candidateTokens = remainingTokens - extraTokens;
          if (candidateBytes >= 2 && candidateTokens > 0) {
            const candidate = boundContextEngineAssembly(
              bounded,
              candidateBytes,
              candidateTokens,
              additionalBytes,
            ).messages;
            const lastUser = retained.findLastIndex((message) => message.role === "user");
            const recent = retained.slice(Math.max(0, lastUser));
            if (
              candidate.length === retained.length &&
              retained.every((message, index) => candidate[index] === message) &&
              recent.every((message) => candidate.includes(message))
            ) {
              guidanceSource = "bounded";
              retainedHistoryTokens = Math.floor((bytes - extraBytes) / 4);
              cut = seedFacts.omittedCount + history.length - candidate.length;
              return [notice, ...prefix, ...candidate, ...active];
            }
          }
        }
        return [notice, ...prefix, ...retained, ...active];
      }
      return activeCount ? [...retained, ...active] : retained;
    };
    let snapshot = await read();
    let bounded = await select(snapshot.messages, snapshot.facts);
    if (
      config?.agents?.defaults?.compaction?.enabled !== false &&
      (snapshot.facts.omittedNonSummary ||
        snapshot.messages
          .slice(0, cut - snapshot.facts.omittedCount)
          .some((message) => message.role !== "compactionSummary"))
    ) {
      const entry = await readSessionEntryReadOnlyInWorker(
        { ...sessionTarget, readConsistency: "latest" },
        assert,
      );
      if (!entry || entry.sessionId !== sessionTarget.sessionId) {
        throw new Error("Session changed before preparing native thread history");
      }
      const expected = {
        sessionId: sessionTarget.sessionId,
        lifecycleRevision: sessionTarget.expectedLifecycleRevision ?? entry.lifecycleRevision,
        activeWriterRunId: sessionTarget.expectedWriterRunId ?? entry.activeWriterRunId,
      };
      requireCompactionWriterEntry(entry, expected);
      const writeTarget = {
        ...sessionTarget,
        expectedLifecycleRevision: expected.lifecycleRevision,
        expectedWriterRunId: expected.activeWriterRunId,
        expectedOwner: expected,
      };
      const runtimeContext: ContextEngineRuntimeContext = {};
      attachCompactionAccountingRecorder(runtimeContext, {
        pendingRequestState: "unresolved",
        pendingUserEntryId: admission?.entryId,
        requestBudget: createCompactionRequestBudget({
          contextWindow: retainedInputTokens + retainedHistoryTokens,
          reserveTokens: 0,
        }),
      });
      const { compactEmbeddedAgentSessionDirect } =
        await import("../embedded-agent-runner/compact.js");
      assert();
      let end: Parameters<typeof emitCompactionProgress>[0] = {
        phase: "end",
        completed: false,
      };
      await emitCompactionProgress({ phase: "start" });
      try {
        const result = await withOwnedSessionTranscriptWrites(
          {
            sessionTarget: writeTarget,
            assertCommitAllowed: assert,
            withTranscriptWrite: async (run) => run(),
          },
          () =>
            compactEmbeddedAgentSessionDirect(
              {
                ...attempt,
                sessionId: sessionTarget.sessionId,
                sessionKey: sessionTarget.sessionKey,
                sessionFile: sessionTarget.sessionKey,
                sessionTarget,
                workspaceDir,
                model: attempt.modelId,
                senderId: attempt.senderId ?? undefined,
                senderName: attempt.senderName ?? undefined,
                senderUsername: attempt.senderUsername ?? undefined,
                senderE164: attempt.senderE164 ?? undefined,
                contextEngineRuntimeContext: runtimeContext,
                trigger: "budget",
                abortSignal: signal,
              },
              (prepared) =>
                persistCompactionBoundaryWithSessionEntryAsync(
                  writeTarget,
                  { prepared, transcriptByteCompactionLatch: null },
                  assert,
                ),
            ),
        );
        if (result.ok && result.compacted) {
          const details = parseCompactionDetails(result.result?.details);
          end = {
            phase: "end",
            completed: true,
            ...(details?.qualityDegraded ? { qualityDegraded: true } : {}),
            ...(details?.summaryRefused ? { summaryRefused: true } : {}),
          };
        }
      } finally {
        await emitCompactionProgress(end);
      }
      assert();
      snapshot = await read();
      bounded = await select(snapshot.messages, snapshot.facts);
    }
    assert();
    if (cut) {
      log.warn(
        `Older history omitted from new runtime thread: sessionId=${sessionId} sessionKey=${redactIdentifier(sessionKey)}`,
      );
      await emitCompactionProgress({ phase: "context_bounded", message: BOUNDED_CONTEXT_NOTICE });
    }
    if (
      !guidanceSource &&
      hasHistoryRecoveryTools(availableTools) &&
      bounded.some((message) => message.role === "compactionSummary")
    ) {
      const mediaBytes = (message: AgentMessage) => {
        const prepared = preparedMedia.get(message);
        if (!prepared) {
          return 0;
        }
        return (
          Buffer.byteLength(prepared.text ?? "", "utf8") +
          (prepared.text ? 2 : 0) +
          prepared.images.reduce(
            (bytes, image) =>
              bytes +
              Math.max(IMAGE_BLOCK_TOKENS * 4, Buffer.byteLength(JSON.stringify(image), "utf8")),
            0,
          )
        );
      };
      const bytes =
        Buffer.byteLength(JSON.stringify(bounded)) +
        bounded.reduce((sum, message) => sum + mediaBytes(message), 0) +
        guidanceBytes;
      const tokens =
        bounded.reduce(
          (sum, message) => sum + estimateTokens(message) + Math.ceil(mediaBytes(message) / 4),
          0,
        ) + guidanceTokens;
      if (bytes <= maxSeedBytes && tokens <= tokenBudget) {
        guidanceSource = "checkpoint";
      }
    }
    if (guidanceSource) {
      onRecoveryGuidance?.(guidanceSource);
    }
    return bounded;
  };
  return {
    prepareBoundedSeed: (request) => withSource(() => prepare(request), request.signal),
    prepareContextMedia:
      prepareMedia &&
      (async (request: AgentHarnessContextMediaRequest) => {
        assertSource();
        const prepared = preparedMedia.get(request.message) ?? (await prepareMedia(request));
        assertSource();
        return prepared;
      }),
  };
}
