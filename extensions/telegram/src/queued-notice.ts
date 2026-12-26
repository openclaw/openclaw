import { logVerbose } from "openclaw/plugin-sdk/runtime-env";

type QueuedNotice = { waiting: number; messageIds: Promise<string[]> };

const queuedNotices = new Map<string, QueuedNotice>();

export function holdTelegramQueuedNotice(params: {
  key: string;
  send: () => Promise<string[]>;
  remove: (messageId: string) => Promise<unknown>;
}): () => void {
  const { key, send, remove } = params;
  const logFailure = (err: unknown) => {
    logVerbose(`telegram: queued notice failed for ${key}: ${String(err)}`);
    return [];
  };
  const notice = queuedNotices.get(key) ?? { waiting: 0, messageIds: Promise.resolve([]) };
  queuedNotices.set(key, notice);
  notice.waiting += 1;
  notice.messageIds = notice.messageIds.then((sent) =>
    sent.length > 0 || notice.waiting === 0 ? sent : send().catch(logFailure),
  );
  let held = true;
  return () => {
    if (!held) {
      return;
    }
    held = false;
    notice.waiting -= 1;
    if (notice.waiting > 0) {
      return;
    }
    const removal = notice.messageIds.then(async (sent) => {
      if (notice.waiting > 0) {
        return sent;
      }
      await Promise.all(sent.map(remove)).catch(logFailure);
      return [];
    });
    notice.messageIds = removal;
    void removal.then(() => {
      if (notice.messageIds === removal) {
        queuedNotices.delete(key);
      }
    });
  };
}
