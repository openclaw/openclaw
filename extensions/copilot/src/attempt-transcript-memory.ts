import type { createSessionTurnHistory } from "openclaw/plugin-sdk/session-transcript-runtime";
import {
  readIdempotencyKey,
  type AttemptTranscriptMessage as TranscriptMessage,
} from "./attempt-transcript-replay.js";
import type { AttemptParamsLike } from "./attempt-types.js";

type InMemoryTranscriptManager = NonNullable<AttemptParamsLike["sessionManager"]>;

type JournalMessage = TranscriptMessage & { idempotencyKey: string };
export type AttemptTurnHistory = {
  append: (
    messages: readonly JournalMessage[],
    options: { prepare: (message: JournalMessage) => JournalMessage | undefined },
  ) => ReturnType<ReturnType<typeof createSessionTurnHistory>["append"]>;
};

export function createInMemoryTurnHistory(
  manager: InMemoryTranscriptManager,
  assertCurrent: () => void,
): AttemptTurnHistory {
  return {
    append: async (messages, { prepare }) => {
      assertCurrent();
      const saved = new Map(
        manager.getEntries().flatMap((entry) => {
          const key = entry.type === "message" ? readIdempotencyKey(entry.message) : undefined;
          return entry.type === "message" && key ? [[key, entry] as const] : [];
        }),
      );
      const results = messages.flatMap((message) => {
        const previous = saved.get(message.idempotencyKey);
        return previous
          ? [{ appended: false, message: previous.message, messageId: previous.id }]
          : [];
      });
      if (results.length === messages.length) {
        return results;
      }
      if (results.length) {
        throw new Error("Copilot transcript found a partial persisted tool group");
      }
      const prepared = messages.flatMap((message) => {
        const ready = prepare(message);
        return ready ? [ready] : [];
      });
      if (prepared.length < messages.length) {
        return [];
      }
      const staged =
        prepared.length > 1 ? await manager.prepareTranscriptRewriteAsync() : undefined;
      const target = staged?.sessionManager ?? manager;
      for (const message of prepared) {
        const result = await target.appendMessageWithTranscriptAnchorAsync(message);
        results.push({
          appended: result.appended,
          message: result.message,
          messageId: result.entryId,
        });
      }
      await staged?.commit(new Map());
      assertCurrent();
      return results;
    },
  };
}
