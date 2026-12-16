import type { CodexThread, CodexTurn } from "./protocol.js";
import { createHistoryReader, type CodexHistorySource } from "./thread-history.js";
import { createCodexHistoryTailReader } from "./transcript-history-projection.js";

type SupervisionHistory = { thread: CodexThread; latestUserMessageCount?: number };

type ReadPurpose = "baseline" | "continue" | { throughTurnId: string | null };

export async function readCodexSupervisionHistory(
  source: CodexHistorySource,
  threadId: string,
  purpose: ReadPurpose,
): Promise<SupervisionHistory> {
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
    return { thread };
  }
  if (thread.historyMode !== "paginated") {
    return { thread: thread.turns?.length ? thread : await read(true) };
  }
  const { turnPages, itemPages } = createHistoryReader(source, threadId);
  const turns: CodexTurn[] = [];
  const readTurn = createCodexHistoryTailReader(thread);
  let importing = false;
  let latestUserMessageCount: number | undefined;
  const result = () => ({
    thread: { ...thread, turns: turns.toReversed() },
    latestUserMessageCount,
  });
  for await (const page of turnPages()) {
    for (const turn of page) {
      if (typeof purpose === "object" && !importing) {
        if (purpose.throughTurnId === null) {
          return { thread: { ...thread, turns: [turn] } };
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
      // A steer may arrive on the newest turn while the last terminal turn is still
      // the import boundary. Count every user item on the newest turn only.
      const baseline = typeof purpose === "string" && !turns.length;
      const { items, userMessageCount, more } = await readTurn(turn, itemPages(turn.id), {
        importing,
        baseline,
      });
      if (baseline) {
        latestUserMessageCount = userMessageCount;
      }
      turns.push({ ...turn, items });
      if (purpose === "baseline" || !more) {
        return result();
      }
    }
  }
  return result();
}
