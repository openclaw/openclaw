import type { RuntimeEnv } from "../runtime-api.js";
import type { FeishuStreamingSession } from "./streaming-card.js";

export function queueFeishuStreamingUpdate(params: {
  queue: Promise<void>;
  session: FeishuStreamingSession | null;
  startPromise: Promise<void> | null;
  text: string;
  accountId: string;
  runtime: RuntimeEnv;
}): Promise<void> {
  const { queue, session, startPromise, text, accountId, runtime } = params;
  return queue.then(async () => {
    if (startPromise) {
      await startPromise;
    }
    if (session?.isActive()) {
      void session
        .update(text)
        .catch((error: unknown) =>
          runtime.error(`feishu[${accountId}] streaming update failed: ${String(error)}`),
        );
    }
  });
}
