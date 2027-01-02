import type { ChatAttachmentImageRequest } from "./chat-attachment-image.ts";
import { createChatAttachmentWorkerQueue } from "./chat-attachment-reads.ts";

async function checkResizeSource(file: File, signal: AbortSignal): Promise<void> {
  const header = new DataView(await file.slice(0, 33).arrayBuffer());
  signal.throwIfAborted();
  if (
    header.byteLength !== 33 ||
    header.getUint32(0) !== 0x89504e47 ||
    header.getUint32(4) !== 0x0d0a1a0a ||
    header.getUint32(8) !== 13 ||
    header.getUint32(12) !== 0x49484452
  ) {
    throw new Error("Invalid PNG header");
  }
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  if (width === 0 || height === 0 || width * height > 25_000_000) {
    throw new Error("PNG dimensions exceed the resize budget");
  }
  for (let offset = 33; offset + 12 <= file.size;) {
    signal.throwIfAborted();
    const chunk = new DataView(await file.slice(offset, offset + 8).arrayBuffer());
    signal.throwIfAborted();
    const length = chunk.getUint32(0);
    const type = chunk.getUint32(4);
    if (length > file.size - offset - 12 || type === 0x49484452) {
      break;
    }
    if (type === 0x6163544c) {
      throw new Error("Animated PNG cannot be resized without losing animation");
    }
    if (type === 0x49444154) {
      return;
    }
    offset += length + 12;
  }
  throw new Error("PNG image data is missing");
}

const enqueueResize = createChatAttachmentWorkerQueue<ChatAttachmentImageRequest, File | null>();

export async function resizeChatAttachmentImage(
  file: File,
  maxBytes: number,
  signal: AbortSignal,
  onProcessingChange: (processing: boolean) => void,
): Promise<File> {
  signal.throwIfAborted();
  onProcessingChange(true);
  await checkResizeSource(file, signal);
  onProcessingChange(false);
  return enqueueResize({
    signal,
    request: { file, maxBytes },
    createWorker: () => {
      onProcessingChange(true);
      return new Worker(new URL("./chat-attachment-image.worker.ts", import.meta.url), {
        type: "module",
      });
    },
    once: true,
    onMessage: (data, finish) => finish(data),
    failure: () =>
      signal.aborted
        ? new DOMException("Image preparation aborted", "AbortError")
        : new Error("Image preparation failed"),
  });
}
