import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { readSessionLogSnapshot } from "./agent-runner-memory-transcript-context.js";

type MemoryFlushSource = Pick<
  Parameters<typeof readSessionLogSnapshot>[0],
  "agentId" | "sessionId" | "sessionKey" | "storePath" | "abortSignal"
>;

export async function resolveMemoryFlushCycle(
  source: MemoryFlushSource,
  compactionCount: number,
): Promise<number> {
  const { contextBoundary } = await readSessionLogSnapshot({
    ...source,
    includeByteSize: false,
    includeContextBoundary: true,
    includeUsage: false,
  });
  if (!contextBoundary) {
    return compactionCount;
  }
  const cycle = sha256HexPrefixCore(`${contextBoundary}\0${compactionCount}`, 12);
  return 2 ** 48 + Number.parseInt(cycle, 16);
}

export async function areMemoryNotesSettled(
  source: MemoryFlushSource & { agentId: string; sessionKey: string; storePath: string },
  covers: (through: string) => boolean,
): Promise<boolean> {
  const entry = await readSessionEntryReadOnlyInWorker({
    agentId: source.agentId,
    sessionKey: source.sessionKey,
    storePath: source.storePath,
    readConsistency: "latest",
  });
  const flush = entry?.memoryFlush;
  return (
    flush?.kind === "succeeded" &&
    flush.compactionCount ===
      (await resolveMemoryFlushCycle(source, entry?.compactionCount ?? 0)) &&
    (flush.through === undefined || covers(flush.through))
  );
}
