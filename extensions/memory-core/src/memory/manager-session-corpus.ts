import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  listSessionTranscriptCorpusEntriesForAgent,
  streamSessionEntry,
  type SessionEntryPage,
  type SessionTranscriptCorpusEntry,
} from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { findForgottenMemorySessionIds } from "../memory-entry-origins.js";
import { isMemorySessionIndexable } from "./manager-session-sync-state.js";

export async function listMemorySessionCorpusEntries(params: {
  config: OpenClawConfig;
  agentId: string;
  readOnly?: boolean;
  includeContentRevision?: boolean;
  selectTargets?: (entries: SessionTranscriptCorpusEntry[]) => SessionTranscriptCorpusEntry[];
}) {
  const { agentId, selectTargets, ...options } = params;
  let entries = (await listSessionTranscriptCorpusEntriesForAgent(agentId, options)).filter(
    (entry) =>
      isMemorySessionIndexable(
        entry,
        entry.artifactKind === "archive-artifact" ? entry.sessionKey : undefined,
      ),
  );
  entries = selectTargets ? selectTargets(entries) : entries;
  const forgotten = await findForgottenMemorySessionIds({
    agentId: params.agentId,
    sessionIds: entries.map((entry) => entry.sessionId),
  });
  return entries.filter((entry) => !forgotten.has(entry.sessionId));
}

export async function readMemorySessionSource(
  params: { entry: SessionTranscriptCorpusEntry; signal?: AbortSignal },
  onPage: (page: SessionEntryPage) => Promise<void>,
) {
  const { entry, signal } = params;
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
      onPage,
      onReset: () => {
        throw new Error("The selected transcript changed; retry the source.");
      },
    },
    signal,
  );
  return summary ? { summary, indexable: isMemorySessionIndexable(summary) } : null;
}
