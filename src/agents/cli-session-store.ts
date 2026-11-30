import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { InternalSessionEntry, SessionEntry } from "../config/sessions.js";
import type { InternalCliSessionBinding as CliSessionBinding } from "../config/sessions/cli-session-binding.types.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { readSessionEntryInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  sessionEntryCommitGuardOptions,
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { formatErrorMessageForDisplay } from "../infra/error-diagnostics.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { appendAgentRunFailure, hasCommittedCliFinalReply } from "./agent-run-result.js";
import {
  applyCliSessionBindingResult,
  assertCliSessionBindingResultCommitAllowed,
  clearCliSession,
  getCliSessionBinding,
  setCliSessionBinding,
} from "./cli-session.js";
import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";

type CliSessionStoreTarget = {
  agentId: string;
  provider: string;
  sessionKey?: string;
  storePath?: string;
  sessionStore?: Record<string, SessionEntry>;
};

function sameCliSessionWriter(entry: InternalSessionEntry, expected: InternalSessionEntry) {
  return (
    entry.sessionId === expected.sessionId &&
    entry.lifecycleRevision === expected.lifecycleRevision &&
    entry.activeWriterRunId === expected.activeWriterRunId
  );
}

async function patchCliSessionBindingInStore(
  params: CliSessionStoreTarget & {
    expectedSession: InternalSessionEntry;
    fallbackEntry?: SessionEntry;
    preserveActivity?: boolean;
    skipMaintenance?: boolean;
    assertCommitAllowed?: SessionSourceAssertion;
    update: (entry: SessionEntry) => boolean;
    onCommitted?: () => void;
  },
): Promise<SessionEntry | undefined> {
  const { sessionKey, storePath } = params;
  if (!sessionKey || !storePath) {
    return undefined;
  }
  const expected = { ...params.expectedSession };
  let committed: SessionEntry | undefined;
  await patchSessionEntryCore(
    { agentId: params.agentId, sessionKey, storePath },
    (entry) => {
      // Native ids can survive reset. Publication belongs to the exact local lifecycle/writer.
      if (!sameCliSessionWriter(entry, expected)) {
        return null;
      }
      const next = { ...entry };
      if (!params.update(next)) {
        return null;
      }
      return {
        cliSessionIds: next.cliSessionIds,
        cliSessionBindings: next.cliSessionBindings,
        claudeCliSessionId: next.claudeCliSessionId,
      };
    },
    {
      fallbackEntry: params.fallbackEntry,
      ...sessionEntryCommitGuardOptions(params.assertCommitAllowed),
      preserveActivity: params.preserveActivity,
      skipMaintenance: params.skipMaintenance,
      onCommitted: (entry) => {
        committed = entry;
        params.onCommitted?.();
        if (params.sessionStore) {
          params.sessionStore[sessionKey] = entry;
        }
      },
    },
  );
  return committed;
}

type CliSessionForkStoreParams = Required<Omit<CliSessionStoreTarget, "sessionStore">> & {
  sessionStore?: Record<string, SessionEntry>;
  expectedCliSessionId: string;
  assertCommitAllowed?: SessionSourceAssertion;
};

function getCliSessionForkSource(entry: SessionEntry, params: CliSessionForkStoreParams) {
  const binding = entry.cliSessionBindings?.[params.provider];
  return binding?.sessionId === params.expectedCliSessionId ? binding : undefined;
}

async function patchCliSessionForkBinding(
  params: CliSessionForkStoreParams,
  updateBinding: (binding: CliSessionBinding) => CliSessionBinding | undefined,
  entry = params.sessionStore?.[params.sessionKey],
): Promise<SessionEntry | undefined> {
  if (!entry || !getCliSessionForkSource(entry, params)) {
    return undefined;
  }
  return await patchCliSessionBindingInStore({
    ...params,
    expectedSession: entry,
    update: (current) => {
      const binding = getCliSessionForkSource(current, params);
      if (!binding) {
        return false;
      }
      const nextBinding = updateBinding(binding);
      if (!nextBinding) {
        return false;
      }
      setCliSessionBinding(current, params.provider, nextBinding);
      return true;
    },
  });
}

/** Arm a checkpointed fork before retrying a stalled resume. */
export async function armCliSessionForkInStore(
  params: CliSessionForkStoreParams & Required<Pick<CliSessionStoreTarget, "sessionStore">>,
): Promise<SessionEntry | undefined> {
  return await patchCliSessionForkBinding(params, (binding) =>
    binding.forkNextResume === true ? undefined : { ...binding, forkNextResume: true },
  );
}

type CompactedSeed = { seedId: string; summaryId: string };

async function findCompactedSeed(binding: CliSessionBinding | undefined, localSessionId: string) {
  const seed = binding?.reseedReceipt ?? binding?.forkedCompactionSeed;
  if (!binding || !seed?.omittedAssistantId || seed.omittedSummaryId) {
    return undefined;
  }
  const { readLostClaudeSeedSummary } = await import("../gateway/cli-session-history.claude.js");
  return await readLostClaudeSeedSummary(binding, localSessionId);
}

function withCompactedSeed(binding: CliSessionBinding, proof?: CompactedSeed): CliSessionBinding {
  const seed = binding.reseedReceipt ?? binding.forkedCompactionSeed;
  if (!proof || !seed || seed.omittedAssistantId !== proof.seedId || seed.omittedSummaryId) {
    return binding;
  }
  return binding.reseedReceipt
    ? { ...binding, reseedReceipt: { ...binding.reseedReceipt, omittedSummaryId: proof.summaryId } }
    : {
        ...binding,
        forkedCompactionSeed: {
          promptHash: seed.promptHash,
          omittedAssistantId: proof.seedId,
          omittedSummaryId: proof.summaryId,
        },
      };
}

/** The admitted CLI lane owns launch; only a distinct native successor consumes the durable marker. */
export function buildCliSessionForkRunParams(
  params: CliSessionForkStoreParams &
    (
      | { expectedSession: InternalSessionEntry | undefined }
      | { sessionStore: Record<string, SessionEntry> }
    ) & {
      abortSignal?: AbortSignal;
    },
  onEntryPatched?: (entry: SessionEntry) => void,
) {
  const { agentId, sessionKey, storePath, expectedCliSessionId } = params;
  const assertCurrent = composeSessionSourceAssertion(
    [params.assertCommitAllowed],
    (assertSource) => {
      assertSource();
      params.abortSignal?.throwIfAborted();
    },
  );
  const expected =
    "expectedSession" in params ? params.expectedSession : params.sessionStore[sessionKey];
  let claimed: SessionEntry | undefined;
  return {
    claimCliSessionFork: async () => {
      if (!expected || !getCliSessionForkSource(expected, params)) {
        return false;
      }
      const current = await readSessionEntryInWorker(
        { agentId, sessionKey, storePath, readConsistency: "latest" },
        assertCurrent,
      );
      if (
        claimed ||
        !current ||
        !sameCliSessionWriter(current, expected) ||
        !getCliSessionForkSource(current, params)?.forkNextResume
      ) {
        return false;
      }
      claimed = current;
      return true;
    },
    persistCliSessionForkSuccessor: async (
      successorCliSessionId: string,
      reseed?: Pick<CliSessionBinding, "resumeCheckpointId" | "reseedReceipt">,
    ) => {
      // Claude can prune the original seed chain from the successor. Carry the
      // proof from the pinned source while it is still available.
      const proof =
        claimed && !reseed
          ? await findCompactedSeed(getCliSessionForkSource(claimed, params), claimed.sessionId)
          : undefined;
      const persisted =
        claimed &&
        successorCliSessionId !== expectedCliSessionId &&
        (await patchCliSessionForkBinding(
          { ...params, assertCommitAllowed: assertCurrent },
          (binding) =>
            binding.forkNextResume
              ? {
                  ...withCompactedSeed(binding, proof),
                  sessionId: successorCliSessionId,
                  forkNextResume: undefined,
                  ...reseed,
                }
              : undefined,
          claimed,
        ));
      if (!persisted) {
        throw new Error("CLI session fork successor could not be persisted");
      }
      onEntryPatched?.(persisted);
    },
  };
}

/** A native result can update continuity only for the binding it resumed. */
function getResumedCliSessionBinding(
  entry: SessionEntry,
  provider: string,
  resultBinding: CliSessionBinding | undefined,
): CliSessionBinding | undefined {
  const stored = getCliSessionBinding(entry, provider);
  return stored?.sessionId === resultBinding?.sessionId ? stored : undefined;
}

/** Compaction rewrites the native transcript, not its account, cursor, or reuse fingerprints. */
export async function persistCliCompactionCheckpoint(
  params: CliSessionStoreTarget & {
    expectedSession: InternalSessionEntry;
    binding: CliSessionBinding;
    skipped: boolean;
    assertCommitAllowed?: SessionSourceAssertion;
  },
): Promise<void> {
  const source = getResumedCliSessionBinding(
    params.expectedSession,
    params.provider,
    params.binding,
  );
  const recovered = await findCompactedSeed(source, params.expectedSession.sessionId);
  if (params.skipped && !recovered) {
    return;
  }
  await patchCliSessionBindingInStore({
    ...params,
    preserveActivity: true,
    skipMaintenance: true,
    update: (entry) => {
      const current = getResumedCliSessionBinding(entry, params.provider, params.binding);
      if (!current || current.forkNextResume) {
        return false;
      }
      const seed = current.reseedReceipt ?? current.forkedCompactionSeed;
      const seedId = seed?.omittedAssistantId;
      const atSeed = seedId !== undefined && seedId === current.resumeCheckpointId;
      const checkpoint = params.skipped
        ? current.resumeCheckpointId
        : params.binding.resumeCheckpointId;
      const proof =
        recovered ??
        (!params.skipped && atSeed && checkpoint ? { seedId, summaryId: checkpoint } : undefined);
      const next = withCompactedSeed(current, proof);
      // A retry can heal missing evidence after ordinary turns. Never rewind their checkpoint.
      const resumeCheckpointId =
        params.skipped && recovered && atSeed && recovered.seedId === seedId
          ? recovered.summaryId
          : checkpoint;
      if (next === current && resumeCheckpointId === current.resumeCheckpointId) {
        return false;
      }
      setCliSessionBinding(entry, params.provider, { ...next, resumeCheckpointId });
      return true;
    },
  });
}

/** A rejected continuity write cannot erase completed effects or reopen model fallback. */
export async function settleCliSessionResult(
  result: EmbeddedAgentRunResult,
  settle: () => Promise<void>,
): Promise<EmbeddedAgentRunResult> {
  try {
    await settle();
    return result;
  } catch (error) {
    if (hasCommittedCliFinalReply(result)) {
      createSubsystemLogger("agents/cli-runner").warn(
        `CLI session continuity could not be saved after final reply commit: ${formatErrorMessageForDisplay(error)}`,
      );
      return result;
    }
    const detail = redactSensitiveText(formatErrorMessageForDisplay(error), { mode: "tools" });
    const diagnostic = truncateUtf16Safe(
      `CLI session continuity could not be saved: ${detail}`,
      1_024,
    );
    return appendAgentRunFailure(result, diagnostic);
  }
}

/** Publish native continuity before the placement owner releases its session lane. */
export async function persistCliSessionBindingResult(
  params: CliSessionStoreTarget & {
    result: EmbeddedAgentRunResult;
    expectedSession?: InternalSessionEntry;
    preserveBinding?: boolean;
    assertSettlementCurrent: SessionSourceAssertion;
    abortSignal?: AbortSignal;
  },
): Promise<EmbeddedAgentRunResult> {
  const expectedSession = params.expectedSession;
  if (!expectedSession) {
    return params.result;
  }
  return await settleCliSessionResult(params.result, async () => {
    await patchCliSessionBindingInStore({
      ...params,
      expectedSession,
      preserveActivity: true,
      skipMaintenance: true,
      update: (entry) => {
        const meta = params.result.meta.agentMeta;
        if (!params.preserveBinding) {
          return applyCliSessionBindingResult(entry, params.provider, meta);
        }
        const resultBinding = meta?.cliSessionBinding;
        const binding = getResumedCliSessionBinding(entry, params.provider, resultBinding);
        const transcriptCursor = resultBinding?.transcriptCursor;
        if (meta?.clearCliSessionBinding === true || !binding || !transcriptCursor) {
          return false;
        }
        // Preserved completions acknowledge input only in the native session they resumed.
        setCliSessionBinding(entry, params.provider, { ...binding, transcriptCursor });
        return true;
      },
      assertCommitAllowed: composeSessionSourceAssertion(
        [params.assertSettlementCurrent],
        (assertSource) =>
          assertCliSessionBindingResultCommitAllowed(
            params.result.meta.agentMeta,
            assertSource,
            params.abortSignal,
          ),
      ),
    });
  });
}

/**
 * A directly stopped first turn has no settled result, but its flushed native session is
 * the chat's only continuity. The turn owner still guards the write; caller abort does not,
 * and an existing binding is never replaced.
 */
export async function persistStoppedFirstCliSessionInStore(
  params: CliSessionStoreTarget & {
    binding: CliSessionBinding;
    expectedSession?: InternalSessionEntry;
    assertSettlementCurrent: SessionSourceAssertion;
  },
): Promise<void> {
  if (!params.expectedSession || getCliSessionBinding(params.expectedSession, params.provider)) {
    return;
  }
  await patchCliSessionBindingInStore({
    ...params,
    expectedSession: params.expectedSession,
    preserveActivity: true,
    skipMaintenance: true,
    assertCommitAllowed: params.assertSettlementCurrent,
    update: (entry) => {
      if (getCliSessionBinding(entry, params.provider)) {
        return false;
      }
      setCliSessionBinding(entry, params.provider, params.binding);
      return true;
    },
  });
}

/** Clears a failed/invalid native binding; a turn owner supplies its exact commit guard. */
export async function clearCliSessionInStore(
  params: CliSessionStoreTarget & {
    expectedSessionId?: string;
    expectedCliSessionId?: string;
    activeSessionEntry?: SessionEntry;
    assertCommitAllowed?: SessionSourceAssertion;
  },
): Promise<SessionEntry | undefined> {
  const entry =
    params.activeSessionEntry ??
    (params.sessionKey ? params.sessionStore?.[params.sessionKey] : undefined);
  if (!entry) {
    return undefined;
  }
  const clearEntry = (current: SessionEntry | undefined) => {
    if (
      !current ||
      (params.expectedCliSessionId &&
        getCliSessionBinding(current, params.provider)?.sessionId !== params.expectedCliSessionId)
    ) {
      return false;
    }
    clearCliSession(current, params.provider);
    current.updatedAt = Date.now();
    return true;
  };
  const clearCachedEntries = () => {
    clearEntry(params.activeSessionEntry);
    clearEntry(params.sessionKey ? params.sessionStore?.[params.sessionKey] : undefined);
  };
  if (!params.sessionKey || !params.storePath) {
    params.assertCommitAllowed?.();
    clearCachedEntries();
    return undefined;
  }
  return await patchCliSessionBindingInStore({
    ...params,
    expectedSession: { ...entry, sessionId: params.expectedSessionId ?? entry.sessionId },
    // Pre-run compaction can seed its known row; post-run clears never recreate a deleted session.
    fallbackEntry: params.expectedSessionId ? undefined : entry,
    update: clearEntry,
    onCommitted: clearCachedEntries,
  });
}
