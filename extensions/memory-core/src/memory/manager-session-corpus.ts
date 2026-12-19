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
  target?: NonNullable<Parameters<typeof listSessionTranscriptCorpusEntriesForAgent>[1]>["target"];
  selectTargets?: (entries: SessionTranscriptCorpusEntry[]) => SessionTranscriptCorpusEntry[];
  onExcluded?: (entry: SessionTranscriptCorpusEntry) => void;
}) {
  const { agentId, selectTargets, onExcluded, ...options } = params;
  let entries = (await listSessionTranscriptCorpusEntriesForAgent(agentId, options)).filter(
    (entry) => {
      const included = isMemorySessionIndexable(
        entry,
        entry.artifactKind === "archive-artifact" ? entry.sessionKey : undefined,
      );
      if (!included) {
        onExcluded?.(entry);
      }
      return included;
    },
  );
  entries = selectTargets ? selectTargets(entries) : entries;
  const forgotten = await findForgottenMemorySessionIds({
    agentId: params.agentId,
    sessionIds: entries.map((entry) => entry.sessionId),
  });
  return entries.filter((entry) => {
    if (forgotten.has(entry.sessionId)) {
      onExcluded?.(entry);
      return false;
    }
    return true;
  });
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
      lifetime: "owner",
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
