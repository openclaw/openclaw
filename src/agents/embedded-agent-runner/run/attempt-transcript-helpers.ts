import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import {
  hasSessionTranscriptMessage,
  resolveSessionTranscriptRuntimeTarget,
  patchSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { readSessionEntryInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import {
  sessionEntryCommitGuardOptions,
  type SessionSourceAssertion,
} from "../../../config/sessions/session-source-authority.js";
import { resolveQuotaSuspensionEntryMaintenance } from "../../../config/sessions/store-maintenance.js";
import type { InternalSessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { sanitizeCompactionReplayMessages } from "../../compaction-replay.js";
import type { AgentMessage } from "../../runtime/index.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import { keepLateNotices } from "../../sessions/session-manager-late-notices.js";
import { sessionManagerReadTranscriptBranch } from "../../sessions/session-manager-view-types.js";
import { log } from "../logger.js";
import { canContinueFromMessage, trimToContinuableTail } from "./compaction-timeout.js";
import type { PreparedEmbeddedAttemptDispatchInput } from "./execution-context.js";
import { isRequestBoundaryCompactedMessage } from "./request-boundary-signal.js";
import { preserveTrailingTranscriptMetadata } from "./transcript-tail-metadata.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type AttemptSessionManager = ReturnType<typeof guardSessionManager>;

export async function resolveAttemptDispatchSessionTarget(params: {
  agentId: string;
  config?: OpenClawConfig;
  sessionKey: string;
  promptState: Pick<
    PreparedEmbeddedAttemptDispatchInput["sessionPromptState"],
    "sessionTarget" | "sessionTargetAdopted" | "sessionId" | "sessionWriterFence"
  >;
}) {
  const state = params.promptState;
  const existing = state.sessionTarget;
  const reusable =
    existing?.sessionKey === params.sessionKey || state.sessionTargetAdopted ? existing : undefined;
  const resolved =
    reusable ??
    (params.sessionKey
      ? await resolveSessionTranscriptRuntimeTarget({
          agentId: params.agentId,
          sessionId: state.sessionId,
          sessionKey: params.sessionKey,
          storePath: resolveSessionStorePathCore(params.config?.session?.store, {
            agentId: params.agentId,
          }),
        })
      : undefined);
  return resolved || state.sessionTarget
    ? { ...state.sessionTarget, ...resolved, ...state.sessionWriterFence }
    : undefined;
}

export async function removeTrailingRequestBoundaryCompactedMessage(params: {
  activeSession: { agent: { state: { messages: AgentMessage[] } } };
  sessionManager: AttemptSessionManager;
}): Promise<void> {
  const messages = params.activeSession.agent.state.messages;
  const removedActiveError = isRequestBoundaryCompactedMessage(messages.at(-1));
  // Same view as the removal below, without copying loaded history to read one entry.
  const persistedTail = params.sessionManager[sessionManagerReadTranscriptBranch]().findLast(
    (entry) => !preserveTrailingTranscriptMetadata(entry),
  );
  const hasPersistedError =
    persistedTail?.type === "message" && isRequestBoundaryCompactedMessage(persistedTail.message);
  const removedPersistedError =
    hasPersistedError &&
    (await params.sessionManager.removeTrailingEntriesAsync(
      (entry) => entry.type === "message" && isRequestBoundaryCompactedMessage(entry.message),
      keepLateNotices({ preserveTrailing: preserveTrailingTranscriptMetadata }),
    )) > 0;
  if (removedActiveError) {
    params.activeSession.agent.state.messages = messages.slice(0, -1);
  }
  if (hasPersistedError && removedActiveError && !removedPersistedError) {
    log.warn(
      "[request-boundary-compaction] removed synthetic assistant error from active session but could not locate matching persisted SessionManager entry",
    );
  }
}

export async function normalizeCompactionRecoveryTranscriptTail(params: {
  activeSession: {
    agent: { state: { messages: AgentMessage[] } };
    preserveSignedThinkingBeforeCompaction?: boolean;
  };
  sessionManager: AttemptSessionManager;
}): Promise<number> {
  const messages = params.activeSession.agent.state.messages;
  const continuableMessages = trimToContinuableTail(messages) ?? [];

  const removedEntries = await params.sessionManager.removeTrailingEntriesAsync(
    (entry) => entry.type === "message" && !canContinueFromMessage(entry.message),
    keepLateNotices({ preserveTrailing: preserveTrailingTranscriptMetadata }),
  );
  params.activeSession.agent.state.messages =
    removedEntries > 0
      ? sanitizeCompactionReplayMessages(params.sessionManager.buildSessionContext().messages, {
          preserveSignedThinking: params.activeSession.preserveSignedThinkingBeforeCompaction,
        })
      : continuableMessages.length === messages.length
        ? messages
        : continuableMessages;
  return removedEntries;
}

export async function loadAttemptSessionEntryAfterQuotaMaintenance(
  params: { agentId: string; storePath: string; sessionKey: string },
  assertCurrent: SessionSourceAssertion,
): Promise<InternalSessionEntry | undefined> {
  const entry = await readSessionEntryInWorker(params, assertCurrent);
  assertCurrent();
  if (!entry?.quotaSuspension) {
    return entry;
  }
  const now = Date.now();
  const maintenance = resolveQuotaSuspensionEntryMaintenance({ entry, now });
  if (!maintenance) {
    return entry;
  }
  const updated = await patchSessionEntryCore(
    params,
    (currentEntry) =>
      resolveQuotaSuspensionEntryMaintenance({
        entry: currentEntry,
        now,
      }),
    {
      skipMaintenance: true,
      takeCacheOwnership: true,
      ...sessionEntryCommitGuardOptions(assertCurrent),
    },
  );
  assertCurrent();
  return updated ?? entry;
}

export async function resolveAttemptTrajectorySessionFile(params: {
  agentId: string;
  config?: OpenClawConfig;
  sessionFile: string;
  sessionId: string;
  sessionKey?: string;
  sessionTarget?: EmbeddedRunAttemptParams["sessionTarget"];
}): Promise<string> {
  const storePath =
    params.sessionTarget?.storePath ??
    resolveSessionStorePathCore(params.config?.session?.store, { agentId: params.agentId });
  if (!storePath || !params.sessionKey) {
    return params.sessionFile;
  }
  return (
    await resolveSessionTranscriptRuntimeTarget({
      agentId: params.agentId,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      storePath,
    })
  ).sessionKey;
}

export async function resolveExistingAttemptTranscriptState(params: {
  agentId: string;
  config?: OpenClawConfig;
  sessionFile: string;
  sessionManager?: EmbeddedRunAttemptParams["sessionManager"];
  sessionId: string;
  sessionKey?: string;
  sessionTarget?: EmbeddedRunAttemptParams["sessionTarget"];
}) {
  if (params.sessionManager) {
    return {
      hasBootstrapTranscriptState: params.sessionManager
        .getEntries()
        .some((entry) => entry.type === "message"),
    };
  }
  const agentId = normalizeOptionalString(params.sessionTarget?.agentId) ?? params.agentId;
  const storePath =
    normalizeOptionalString(params.sessionTarget?.storePath) ??
    resolveSessionStorePathCore(params.config?.session?.store, { agentId });
  const sessionId = normalizeOptionalString(params.sessionTarget?.sessionId) ?? params.sessionId;
  const sessionKey =
    normalizeOptionalString(params.sessionTarget?.sessionKey) ??
    normalizeOptionalString(params.sessionKey);
  let hasBootstrapTranscriptState = false;
  if (storePath && sessionKey) {
    try {
      hasBootstrapTranscriptState = await hasSessionTranscriptMessage({
        agentId,
        sessionId,
        sessionKey,
        storePath,
      });
    } catch {
      hasBootstrapTranscriptState = false;
    }
  }
  return { hasBootstrapTranscriptState };
}
