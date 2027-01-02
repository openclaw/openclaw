import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";
import { getMessageFromEntryForCompaction } from "../../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import type { SessionTreeEntry } from "../../../packages/agent-core/src/harness/types.js";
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

/** The flush that saved notes in the current cycle. Without `through` it settles the whole cycle. */
export async function readCycleMemoryFlush(
  source: MemoryFlushSource & { agentId: string; sessionKey: string; storePath: string },
): Promise<{ through?: string } | undefined> {
  const entry = await readSessionEntryReadOnlyInWorker({
    agentId: source.agentId,
    sessionKey: source.sessionKey,
    storePath: source.storePath,
    readConsistency: "latest",
  });
  const flush = entry?.memoryFlush;
  return flush?.kind === "succeeded" &&
    flush.compactionCount === (await resolveMemoryFlushCycle(source, entry?.compactionCount ?? 0))
    ? flush
    : undefined;
}

/** Whether the history before `firstKeptEntryId` has messages that the flush did not read. */
export function replacesUnsavedMessages(
  branch: readonly SessionTreeEntry[],
  through: string,
  firstKeptEntryId: string | undefined,
): boolean {
  const flushed = branch.findIndex(({ id }) => id === through);
  const kept = branch.findIndex(({ id }) => id === firstKeptEntryId);
  return (
    flushed < 0 ||
    branch
      .slice(flushed + 1, kept < 0 ? undefined : kept)
      .some((entry) => getMessageFromEntryForCompaction(entry) !== undefined)
  );
}

/** The user message a compaction keeps because no reply or tool result follows it yet. */
export function findUnansweredRequest(
  branch: readonly SessionTreeEntry[],
): SessionTreeEntry | undefined {
  const answered = branch.findLastIndex(
    (entry) =>
      entry.type === "message" &&
      (entry.message.role === "toolResult" ||
        (entry.message.role === "assistant" && entry.message.stopReason !== "error")),
  );
  return branch
    .slice(answered + 1)
    .findLast((entry) => entry.type === "message" && entry.message.role === "user");
}
