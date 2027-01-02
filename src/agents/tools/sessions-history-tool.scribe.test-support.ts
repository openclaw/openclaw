import { ConversationScribeWork } from "../knowledge-conversation-scribe.js";
import { historyFixture, readHistoryDetails } from "./sessions-history-tool.test-support.js";

export function scribeHistory(
  key: string,
  updatedAt: number,
  gateway: Parameters<typeof historyFixture>[0],
  { through, sibling, maxBytes }: { through?: number; sibling?: string; maxBytes?: number } = {},
) {
  const pending = sibling ? [key, sibling] : [key];
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    "- Conversations: active only, from any time.\n- Each run: learn up to 2 pending conversations.\nUse knowledge_plan_conversations.",
  )!;
  work.observe(
    "sessions_list",
    {
      details: {
        sessions: pending.map((sessionKey) => ({ key: sessionKey, updatedAt })),
        hasMore: false,
      },
    },
    false,
  );
  work.inventory();
  work.observe(
    "knowledge_plan_conversations",
    {
      details: {
        pending,
        covered: [],
        coveredCount: 0,
        remaining: 0,
        previousCursors: through === undefined ? [] : [{ sessionKey: key, through }],
      },
    },
    false,
  );
  const { tool } = historyFixture(gateway, {
    agentSessionKey: key,
    getToolResultMaxBytes: maxBytes === undefined ? undefined : () => maxBytes,
    historyAfter: work.historyAfter.bind(work),
    recoveryExhausted: work.recoveryExhausted.bind(work),
  });
  const request = (offset: number, limit = 1, maxChars = 8000, sessionKey = "current") =>
    tool.execute("read", { sessionKey, offset, limit, maxChars, conversationOnly: true });
  const observe = (result: Awaited<ReturnType<typeof request>>) => {
    work.observe("sessions_history", result, false);
    return readHistoryDetails(result);
  };
  const read = async (...args: Parameters<typeof request>) => observe(await request(...args));
  return { work, tool, read, request, observe };
}
