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
  params: {
    entry: SessionTranscriptCorpusEntry;
    signal?: AbortSignal;
    sourceLineLimit?: number;
  },
  onPage: (page: SessionEntryPage) => Promise<void>,
) {
  const { entry, signal, sourceLineLimit } = params;
  let reset = false;
  let lineCount = 0;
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
        if (reset) {
          return;
        }
        const boundary =
          sourceLineLimit === undefined
            ? -1
            : page.lineMap.findIndex((line) => line > sourceLineLimit);
        const count = boundary < 0 ? page.lines.length : boundary;
        lineCount += count;
        if (count > 0) {
          await onPage(
            count === page.lines.length
              ? page
              : {
                  ...page,
                  lines: page.lines.slice(0, count),
                  lineMap: page.lineMap.slice(0, count),
                  messageTimestampsMs: page.messageTimestampsMs.slice(0, count),
                  lineProvenance: page.lineProvenance.slice(0, count),
                  ...(page.entryIds ? { entryIds: page.entryIds.slice(0, count) } : {}),
                  ...(page.corpusLines
                    ? {
                        corpusLines: Object.fromEntries(
                          Object.entries(page.corpusLines).filter(
                            ([index]) => Number(index) < count,
                          ),
                        ),
                      }
                    : {}),
                },
          );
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
  return { summary: { ...summary, lineCount }, indexable };
}
