import { CanvasSink, CustomSource, Input, QTFF } from "mediabunny";
import { listen } from "../reactive/listener.ts";

const MAX_PREVIEW_BYTES = 512 * 1024;

export async function readQuickTimePoster(
  src: string,
  size: number,
  width: number,
  height: number,
  signal: AbortSignal,
): Promise<Blob | null> {
  signal.throwIfAborted();
  let remaining = Math.min(MAX_PREVIEW_BYTES, size - 1);
  let requests = 16;
  const source = new CustomSource({
    getSize: () => size,
    prefetchProfile: size > MAX_PREVIEW_BYTES ? "fileSystem" : "none",
    async read(start, end) {
      remaining -= end - start;
      if (remaining < 0 || --requests < 0) {
        throw new Error("Video preview exceeds its read budget");
      }
      const range = `${start}-${end - 1}`;
      const response = await fetch(src, {
        headers: { Range: `bytes=${range}` },
        mode: "same-origin",
        redirect: "error",
        signal,
      });
      if (
        response.status !== 206 ||
        response.headers.get("Content-Range") !== `bytes ${range}/${size}` ||
        Number(response.headers.get("Content-Length")) !== end - start
      ) {
        await response.body?.cancel();
        throw new Error("Video preview range unavailable");
      }
      return new Uint8Array(await response.arrayBuffer());
    },
  });
  const input = new Input({ formats: [QTFF], source });
  const stop = listen(signal, "abort", () => input.dispose(), { once: true });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || (await track.getDisplayWidth()) * (await track.getDisplayHeight()) > 16_777_216) {
      return null;
    }
    const sink = new CanvasSink(track, { width, height, fit: "cover" });
    const frame = await sink.getCanvas(await track.getFirstTimestamp());
    if (!frame || signal.aborted) {
      return null;
    }
    const { canvas } = frame;
    return canvas instanceof HTMLCanvasElement
      ? new Promise<Blob | null>((resolve) => {
          canvas.toBlob(resolve, "image/jpeg", 0.8);
        })
      : canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
  } finally {
    stop();
    input.dispose();
  }
}
