// CLI session binding lookup shared by session lifecycle and agent runtime code.
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { CliSessionBinding, SessionEntry } from "./types.js";

export type CliSessionReseedReceipt = {
  version: 1;
  promptHash: string;
  localSessionId: string;
  userTurnDisposition: "persisted" | "omitted";
  /** Native assistant row produced only to initialize a fork for manual compaction. */
  omittedAssistantId?: string;
  /** Native compact summary of the recovery turn; later summaries are ordinary history. */
  omittedSummaryId?: string;
};

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
type CliSessionBindingEntry = Pick<SessionEntry, "cliSessionBindings" | "cliSessionIds">;

export function normalizeCliTranscriptCursor(value: CliSessionBinding["transcriptCursor"]) {
  const localSessionId = normalizeOptionalString(value?.localSessionId);
  const runId = normalizeOptionalString(value?.runId);
  const entryId = value?.entryId === null ? null : normalizeOptionalString(value?.entryId);
  return localSessionId && runId && entryId !== undefined
    ? { localSessionId, entryId, runId, userEntryId: normalizeOptionalString(value?.userEntryId) }
    : undefined;
}

export function normalizeCliSessionReseedReceipt(
  value: CliSessionReseedReceipt | undefined,
): CliSessionReseedReceipt | undefined {
  const promptHash = normalizeOptionalString(value?.promptHash);
  const localSessionId = normalizeOptionalString(value?.localSessionId);
  const userTurnDisposition = value?.userTurnDisposition;
  const omittedAssistantId = normalizeOptionalString(value?.omittedAssistantId);
  const omittedSummaryId = normalizeOptionalString(value?.omittedSummaryId);
  if (
    value?.version !== 1 ||
    !promptHash ||
    !SHA256_HEX_PATTERN.test(promptHash) ||
    !localSessionId ||
    (userTurnDisposition !== "persisted" && userTurnDisposition !== "omitted")
  ) {
    return undefined;
  }
  return {
    version: 1,
    promptHash,
    localSessionId,
    userTurnDisposition,
    ...(omittedAssistantId ? { omittedAssistantId } : {}),
    ...(omittedSummaryId ? { omittedSummaryId } : {}),
  };
}

/**
 * Re-own omitted reseed receipts when a reset intentionally preserves the
 * native CLI conversation. Persisted turns keep their old owner and fail open
 * because their canonical user row belongs to the archived local transcript.
 */
export function rebindCliSessionReseedReceiptsForReset(
  bindings: Record<string, CliSessionBinding> | undefined,
  localSessionId: string,
): Record<string, CliSessionBinding> | undefined {
  const normalizedLocalSessionId = normalizeOptionalString(localSessionId);
  if (!bindings || !normalizedLocalSessionId) {
    return bindings;
  }

  let rebound: Record<string, CliSessionBinding> | undefined;
  for (const [provider, binding] of Object.entries(bindings)) {
    const receipt = normalizeCliSessionReseedReceipt(binding.reseedReceipt);
    if (!receipt || receipt.userTurnDisposition !== "omitted") {
      continue;
    }
    rebound ??= { ...bindings };
    rebound[provider] = {
      ...binding,
      reseedReceipt: {
        ...receipt,
        localSessionId: normalizedLocalSessionId,
      },
    };
  }
  return rebound ?? bindings;
}

/** Read the stored provider-keyed CLI session binding. */
export function getCliSessionBinding(
  entry: CliSessionBindingEntry | undefined,
  provider: string,
): CliSessionBinding | undefined {
  if (!entry) {
    return undefined;
  }
  const normalized = normalizeProviderId(provider);
  const fromBindings = entry.cliSessionBindings?.[normalized];
  const bindingSessionId = normalizeOptionalString(fromBindings?.sessionId);
  if (bindingSessionId) {
    return {
      sessionId: bindingSessionId,
      resumeCheckpointId: normalizeOptionalString(fromBindings?.resumeCheckpointId),
      ...(fromBindings?.forceReuse === true ? { forceReuse: true } : {}),
      ...(fromBindings?.forkNextResume === true ? { forkNextResume: true } : {}),
      authProfileId: normalizeOptionalString(fromBindings?.authProfileId),
      authEpoch: normalizeOptionalString(fromBindings?.authEpoch),
      authEpochVersion: fromBindings?.authEpochVersion,
      extraSystemPromptHash: normalizeOptionalString(fromBindings?.extraSystemPromptHash),
      messageToolPolicyHash: normalizeOptionalString(fromBindings?.messageToolPolicyHash),
      promptToolNamesHash: normalizeOptionalString(fromBindings?.promptToolNamesHash),
      cwdHash: normalizeOptionalString(fromBindings?.cwdHash),
      mcpConfigHash: normalizeOptionalString(fromBindings?.mcpConfigHash),
      mcpResumeHash: normalizeOptionalString(fromBindings?.mcpResumeHash),
      reseedReceipt: normalizeCliSessionReseedReceipt(fromBindings?.reseedReceipt),
      ...(fromBindings?.forkedCompactionSeed
        ? { forkedCompactionSeed: fromBindings.forkedCompactionSeed }
        : {}),
      transcriptCursor: normalizeCliTranscriptCursor(fromBindings?.transcriptCursor),
    };
  }
  const fromMap = entry.cliSessionIds?.[normalized];
  const normalizedFromMap = normalizeOptionalString(fromMap);
  if (normalizedFromMap) {
    return { sessionId: normalizedFromMap };
  }
  return undefined;
}

// A copied binding must branch at the recorded checkpoint even if the parent advances.
// Retain account/environment validation; force-reuse and reseed receipts belong to the parent.
export function forkCliSessionBindings(
  parent: (CliSessionBindingEntry & Pick<SessionEntry, "sessionId">) | undefined,
  supportsFork: (provider: string) => boolean,
): Record<string, CliSessionBinding> | undefined {
  const providers = new Set([
    ...Object.keys(parent?.cliSessionBindings ?? {}),
    ...Object.keys(parent?.cliSessionIds ?? {}),
  ]);
  const forked: Record<string, CliSessionBinding> = {};
  for (const provider of providers) {
    const binding = getCliSessionBinding(parent, provider);
    if (binding?.resumeCheckpointId && supportsFork(provider)) {
      const {
        reseedReceipt,
        transcriptCursor: _transcriptCursor,
        forceReuse: _forceReuse,
        ...inherited
      } = binding;
      // Only the maintenance rows are intrinsic to the native history. An ordinary
      // reseed receipt describes a user turn in the parent's local transcript (#155591).
      if (
        reseedReceipt?.omittedAssistantId &&
        reseedReceipt.localSessionId === parent?.sessionId &&
        reseedReceipt.userTurnDisposition === "omitted"
      ) {
        inherited.forkedCompactionSeed = {
          promptHash: reseedReceipt.promptHash,
          omittedAssistantId: reseedReceipt.omittedAssistantId,
          ...(reseedReceipt.omittedSummaryId
            ? { omittedSummaryId: reseedReceipt.omittedSummaryId }
            : {}),
        };
      }
      forked[normalizeProviderId(provider)] = { ...inherited, forkNextResume: true };
    }
  }
  return Object.keys(forked).length > 0 ? forked : undefined;
}

export function clearAllCliSessions(
  entry: Partial<Pick<SessionEntry, "cliSessionBindings" | "cliSessionIds" | "claudeCliSessionId">>,
): void {
  entry.cliSessionBindings = undefined;
  entry.cliSessionIds = undefined;
  entry.claudeCliSessionId = undefined;
}

export function hasCliSessionReuseMetadata(binding: CliSessionBinding): boolean {
  return Object.entries(binding).some(([key, value]) => key !== "sessionId" && value !== undefined);
}
