import { saveMediaStream, type SavedMedia } from "openclaw/plugin-sdk/media-store";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";

export async function saveMediaStreamWithIdleTimeout(
  stream: AsyncIterable<unknown>,
  contentType: string | undefined,
  maxBytes: number,
  fileName: string | undefined,
  chunkTimeoutMs: number,
): Promise<SavedMedia> {
  let teardownAttempted = false;
  const teardownSource = () => {
    if (teardownAttempted) {
      return;
    }
    teardownAttempted = true;
    try {
      const s = stream as { destroy?: () => void };
      if (typeof s.destroy === "function") {
        s.destroy();
      }
    } catch {}
  };
  try {
    return await saveMediaStream(
      {
        async *[Symbol.asyncIterator]() {
          const iterator = stream[Symbol.asyncIterator]();
          let exhausted = false;
          try {
            while (true) {
              const nextPromise = iterator.next();
              let result: IteratorResult<unknown>;
              try {
                result = await raceWithTimeout(nextPromise, chunkTimeoutMs, () => {
                  throw Object.assign(
                    new Error(
                      `Feishu media download stalled: no data received for ${chunkTimeoutMs}ms`,
                    ),
                    { name: "FeishuInboundMediaTimeoutError" },
                  );
                });
              } catch (error) {
                teardownSource();
                throw error;
              }
              if (result.done) {
                exhausted = true;
                return;
              }
              yield result.value;
            }
          } finally {
            if (!exhausted && typeof iterator.return === "function") {
              iterator.return().catch(() => undefined);
            }
          }
        },
      },
      contentType,
      "inbound",
      maxBytes,
      fileName,
    );
  } catch (error) {
    teardownSource();
    throw error;
  }
}
