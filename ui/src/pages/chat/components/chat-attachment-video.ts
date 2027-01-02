import { createChatAttachmentWorkerQueue } from "./chat-attachment-reads.ts";

export type VideoCompressionRequest = { file: File; maxBytes: number };
type VideoCompressionError = "unsupported" | "too-large" | "failed";
export type VideoCompressionResponse =
  | { type: "progress"; progress: number }
  | { type: "ready"; file: File }
  | { type: "error"; reason: VideoCompressionError };

const enqueueCompression = createChatAttachmentWorkerQueue<
  VideoCompressionRequest,
  VideoCompressionResponse,
  VideoCompressionError
>();

export function compressChatAttachmentVideo(
  file: File,
  maxBytes: number,
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
): Promise<File> {
  let timer: ReturnType<typeof setTimeout>;
  const armWatchdog = (fail: () => void) => {
    clearTimeout(timer);
    timer = setTimeout(fail, 120_000);
  };
  return enqueueCompression({
    signal,
    request: { file, maxBytes },
    createWorker: () =>
      new Worker(new URL("./chat-attachment-video.worker.ts", import.meta.url), {
        type: "module",
      }),
    beforePost: armWatchdog,
    onFinish: () => clearTimeout(timer),
    onMessage: (data, finish) => {
      if (data.type === "progress") {
        armWatchdog(finish);
        onProgress(data.progress);
      } else if (data.type === "ready") {
        finish(data.file);
      } else {
        finish(undefined, data.reason);
      }
    },
    failure: (reason = "failed") => new Error(signal.aborted ? "aborted" : reason),
  });
}
