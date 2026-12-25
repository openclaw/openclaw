import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  listSessionTranscriptCorpusEntriesForAgent,
  sessionPathForFile,
  sessionPathForSessionIdentity,
  streamSessionEntry,
  type SessionEntryPage,
  type SessionTranscriptCorpusEntry,
} from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { extractTranscriptIdentityFromSessionsMemoryHit } from "openclaw/plugin-sdk/session-transcript-hit";
import { findForgottenMemorySessionIds } from "../memory-entry-origins.js";
import {
  isMemorySessionIndexable,
  selectRetainedChatWindows,
} from "./manager-session-sync-state.js";

export async function listMemorySessionCorpusEntries(params: {
  config: OpenClawConfig;
  agentId: string;
  selectTargets?: (entries: SessionTranscriptCorpusEntry[]) => SessionTranscriptCorpusEntry[];
}) {
  const { config, agentId, selectTargets } = params;
  let entries = selectRetainedChatWindows(
    await listSessionTranscriptCorpusEntriesForAgent(agentId, {
      config,
      includeRetainedSqlite: true,
      readOnly: true,
    }),
  ).filter((entry) =>
    isMemorySessionIndexable(
      entry,
      entry.artifactKind === "active-session" ? undefined : entry.sessionKey,
    ),
  );
  entries = selectTargets ? selectTargets(entries) : entries;
  const forgotten = await findForgottenMemorySessionIds({
    agentId: params.agentId,
    sessionIds: entries.map((entry) => entry.sessionId),
  });
  return entries.filter((entry) => !forgotten.has(entry.sessionId));
}

export async function isMemorySessionSourceRemoved(params: {
  config: OpenClawConfig;
  agentId: string;
  sourcePath: string;
}) {
  const { config, agentId, sourcePath } = params;
  const identity = extractTranscriptIdentityFromSessionsMemoryHit(sourcePath);
  if (!identity || (identity.ownerAgentId && identity.ownerAgentId !== agentId)) {
    return false;
  }
  const forgotten = await findForgottenMemorySessionIds({ agentId, sessionIds: [identity.stem] });
  if (forgotten.has(identity.stem)) {
    return false;
  }
  const entries = await listSessionTranscriptCorpusEntriesForAgent(agentId, {
    config,
    includeRetainedSqlite: true,
    readOnly: true,
  });
  return !entries.some(
    (entry) =>
      (entry.transcriptSource === "sqlite"
        ? sessionPathForSessionIdentity(entry.agentId, entry.sessionId)
        : sessionPathForFile(entry.sessionFile)) === sourcePath,
  );
}

export async function readMemorySessionSource(
  params: { entry: SessionTranscriptCorpusEntry; signal?: AbortSignal },
  onPage: (page: SessionEntryPage) => Promise<void>,
) {
  const { entry, signal } = params;
  let reset = false;
  const summary = await streamSessionEntry(
    entry.sessionFile,
    {
      generatedByDreamingNarrative: entry.generatedByDreamingNarrative === true,
      generatedByCronRun: entry.generatedByCronRun === true,
      sessionKind: entry.sessionKind,
      sessionKey: entry.sessionKey,
      updatedAtMs: entry.updatedAtMs,
      ...(entry.transcriptSource === "sqlite" && entry.storePath
        ? { agentId: entry.agentId, sessionId: entry.sessionId, storePath: entry.storePath }
        : {}),
    },
    {
      onPage: async (page) => {
        if (!reset) {
          await onPage(page);
        }
      },
      onReset: () => {
        reset = true;
      },
    },
    signal,
  );
  if (!summary) {
    return null;
  }
  const indexable = isMemorySessionIndexable(summary);
  if (reset && indexable) {
    throw new Error("The selected transcript changed; retry the source.");
  }
  return { summary, indexable };
}
