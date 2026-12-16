import type { CodexTurn } from "./protocol.js";
import { createHistoryReader, type CodexHistorySource } from "./thread-history.js";
import { createCodexHistoryTailReader } from "./transcript-history-projection.js";

type ReadPurpose = "baseline" | "continue" | { throughTurnId: string | null };

export async function readCodexSupervisionHistory(
  source: CodexHistorySource,
  threadId: string,
  purpose: ReadPurpose,
) {
  const read = async (includeTurns: boolean) => {
    const thread = await source.readThread(threadId, includeTurns);
    if (thread?.id !== threadId) {
      throw new Error("Codex app-server returned a different thread than requested");
    }
    return thread;
  };
  const thread = await read(false);
  if (
    thread.status?.type === "active" &&
    (purpose === "continue" || (typeof purpose === "object" && purpose.throughTurnId === null))
  ) {
    return thread;
  }
  if (thread.historyMode !== "paginated") {
    return thread.turns?.length ? thread : read(true);
  }
  const { turnPages, withItems } = createHistoryReader(source, threadId);
  const turns: CodexTurn[] = [];
  const canReadMore = createCodexHistoryTailReader(thread);
  let importing = false;
  for await (const page of turnPages()) {
    for (const turn of page) {
      if (typeof purpose === "object" && !importing) {
        if (purpose.throughTurnId === null) {
          return { ...thread, turns: [turn] };
        }
        if (turn.id !== purpose.throughTurnId) {
          continue;
        }
        importing = true;
      }
      if (!importing && purpose === "continue") {
        importing =
          turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted";
        if (!importing && turns.length) {
          continue;
        }
      }
      const complete = await withItems(turn);
      turns.push(complete);
      if (purpose === "baseline" || (importing && !canReadMore(complete))) {
        return { ...thread, turns: turns.toReversed() };
      }
    }
  }
  return { ...thread, turns: turns.toReversed() };
}
