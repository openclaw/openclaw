// CLI session binding lookup shared by session lifecycle and agent runtime code.
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import type { SessionEntry as TranscriptEntry } from "../../agents/sessions/session-manager-types.js";
import type { CliSessionBinding, CliSessionReseedReceipt } from "./cli-session-binding.types.js";
import type { SessionEntry } from "./types.js";

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
type CliSessionBindingEntry = Pick<SessionEntry, "cliSessionBindings" | "cliSessionIds">;

export type CliForkReplay = {
  checkpointSessionId: string;
  checkpointId: string;
  userEntryIds: ReadonlySet<string>;
};

export type OpeningCliFork = CliForkReplay & {
  sourceSessionId: string;
  successorSessionId?: string;
};

/** A fork can acquire its new native session ID before it records a new checkpoint. */
export function resolveInheritedCliForkReplay(
  binding: CliSessionBinding | undefined,
  opening: OpeningCliFork | undefined,
): CliForkReplay | undefined {
  return opening &&
    binding?.forkNextResume &&
    binding.resumeCheckpointId === opening.checkpointId &&
    (binding.sessionId === opening.sourceSessionId ||
      binding.sessionId === opening.successorSessionId)
    ? opening
    : undefined;
}

export function readCliTranscriptRunMetadata(message: object) {
  return asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
}

/** A resume cursor covers the turn and its confirmed steers; a fork selects only the steers. */
export function matchCliTranscriptRun(
  message: object,
  runId: string | undefined,
): "turn" | "steer" | undefined {
  if (runId === undefined) {
    return undefined;
  }
  const metadata = readCliTranscriptRunMetadata(message);
  if (metadata?.steerTargetRunId === runId) {
    return "steer";
  }
  return metadata?.runId === runId ? "turn" : undefined;
}

export function normalizeCliTranscriptCursor(value: CliSessionBinding["transcriptCursor"]) {
  const localSessionId = normalizeOptionalString(value?.localSessionId);
  const runId = normalizeOptionalString(value?.runId);
  const entryId = value?.entryId === null ? null : normalizeOptionalString(value?.entryId);
  return localSessionId && runId && entryId !== undefined
    ? { localSessionId, entryId, runId, userEntryId: normalizeOptionalString(value?.userEntryId) }
    : undefined;
}

/** The native reply id a Claude reply recorded in this native session: its resume checkpoint. */
function readCliTranscriptCheckpointId(
  entry: TranscriptEntry,
  sessionId: string,
): string | undefined {
  if (
    entry.type !== "message" ||
    entry.message.role !== "assistant" ||
    (entry.message.provider !== "claude-cli" &&
      !isTranscriptArtifactProvider(entry.message.provider))
  ) {
    return undefined;
  }
  // A delivered reply keeps OpenClaw as its transcript author and Claude as its native origin.
  const meta = readCliTranscriptRunMetadata(entry.message);
  return meta?.importedFrom === "claude-cli" &&
    meta.cliSessionId === sessionId &&
    typeof meta.externalId === "string"
    ? meta.externalId
    : undefined;
}

/**
 * The native checkpoint a copied branch ends on, when its last message is a reply the binding's
 * native session recorded; a fork resumed there reads exactly the copied conversation.
 */
export function resolveCliTranscriptEndCheckpoint(
  entries: readonly TranscriptEntry[],
  binding: CliSessionBinding,
): string | undefined {
  const last = entries.findLast((entry) => entry.type === "message");
  return last && readCliTranscriptCheckpointId(last, binding.sessionId);
}

/** First unseen entry in the copied branch, according to the binding's cursor or native checkpoint. */
export function resolveCliTranscriptResumeStart(params: {
  entries: readonly TranscriptEntry[];
  binding?: CliSessionBinding;
  localSessionId?: string;
  lastOrdinaryReply?: number;
  windowStart: number;
}): number | undefined {
  const { entries, binding, localSessionId, lastOrdinaryReply, windowStart } = params;
  if (binding?.forkNextResume) {
    const checkpointId = binding.resumeCheckpointId;
    if (!checkpointId) {
      return undefined;
    }
    const checkpoint = entries.findLastIndex(
      (entry) =>
        (binding.compactionAnchor?.checkpointId === checkpointId &&
          entry.id === binding.compactionAnchor.entryId) ||
        readCliTranscriptCheckpointId(entry, binding.sessionId) === checkpointId,
    );
    if (checkpoint >= windowStart) {
      return checkpoint + 1;
    }
    // A summary pinned to the closing reset resumes at the first post-reset entry.
    const marker = entries[checkpoint];
    return marker?.type === "reset" &&
      checkpoint + 1 === windowStart &&
      marker === entries.findLast((entry) => entry.type === "reset")
      ? windowStart
      : undefined;
  }

  const cursor = binding?.transcriptCursor;
  if (cursor && cursor.localSessionId !== localSessionId) {
    return undefined;
  }
  const since = cursor
    ? cursor.entryId === null
      ? -1
      : entries.findIndex((entry) => entry.id === cursor.entryId)
    : lastOrdinaryReply;
  // A missing stored anchor is different from a cursor recorded before the first entry.
  if (
    since === undefined ||
    since < windowStart - 1 ||
    (cursor && cursor.entryId !== null && since < 0)
  ) {
    return undefined;
  }
  return since + 1;
}

export function normalizeCliSessionReseedReceipt(
  value: CliSessionReseedReceipt | undefined,
): CliSessionReseedReceipt | undefined {
  const promptHash = normalizeOptionalString(value?.promptHash);
  const localSessionId = normalizeOptionalString(value?.localSessionId);
  const userTurnDisposition = value?.userTurnDisposition;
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
      ...(fromBindings?.compactionAnchor
        ? { compactionAnchor: fromBindings.compactionAnchor }
        : {}),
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
  parent: CliSessionBindingEntry | undefined,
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
        reseedReceipt: _reseedReceipt,
        transcriptCursor: _transcriptCursor,
        forceReuse: _forceReuse,
        ...inherited
      } = binding;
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
