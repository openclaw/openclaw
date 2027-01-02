import { stat } from "node:fs/promises";
import path from "node:path";
import { runFfmpeg } from "openclaw/plugin-sdk/media-runtime";
import { writeExternalFileWithinRoot } from "openclaw/plugin-sdk/security-runtime";
import { resolvePreferredOpenClawTmpDir, withTempWorkspace } from "openclaw/plugin-sdk/temp-path";

export class WhatsAppGifConversionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "WhatsAppGifConversionError";
  }
}

export class WhatsAppGifTooLargeError extends Error {
  readonly outputBytes: number;
  readonly maxBytes: number;

  constructor(outputBytes: number, maxBytes: number) {
    super(
      `Converting this GIF to MP4 for WhatsApp produced ${outputBytes} bytes, ` +
        `which exceeds the configured WhatsApp media cap of ${maxBytes} bytes. ` +
        "Send a smaller or shorter GIF, raise channels.whatsapp.mediaMaxMb, " +
        "or send the GIF as a document with forceDocument/asDocument.",
    );
    this.name = "WhatsAppGifTooLargeError";
    this.outputBytes = outputBytes;
    this.maxBytes = maxBytes;
  }
}

export async function transcodeWhatsAppGifToMp4(params: {
  gifBuffer: Buffer;
  maxOutputBytes?: number;
}): Promise<Buffer> {
  return await withTempWorkspace(
    {
      rootDir: resolvePreferredOpenClawTmpDir(),
      prefix: "whatsapp-gif-mp4-",
    },
    async (workspace) => {
      const inputPath = await workspace.store.write("input.gif", params.gifBuffer, {
        durable: false,
      });
      await writeExternalFileWithinRoot({
        rootDir: workspace.dir,
        path: "output.mp4",
        write: async (outputPath) => {
          await runFfmpeg([
            "-hide_banner",
            "-loglevel",
            "error",
            "-max_alloc",
            String(256 * 1024 * 1024),
            "-filter_threads",
            "2",
            "-y",
            "-protocol_whitelist",
            "file",
            "-f",
            "gif",
            "-max_pixels",
            String(4096 * 4096),
            "-threads",
            "2",
            "-i",
            inputPath,
            "-map_metadata",
            "-1",
            "-map_chapters",
            "-1",
            "-an",
            "-sn",
            "-dn",
            "-vf",
            String.raw`scale=w='max(2\,trunc(iw*min(1\,min(1920/iw\,1080/ih))/2)*2)':h='max(2\,trunc(ih*min(1\,min(1920/iw\,1080/ih))/2)*2)'`,
            "-c:v",
            "libx264",
            "-threads",
            "2",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
            ...(params.maxOutputBytes === undefined
              ? []
              : ["-fs", String(params.maxOutputBytes + 1)]),
            outputPath,
          ]);
        },
      });
      if (params.maxOutputBytes !== undefined) {
        const { size } = await stat(path.join(workspace.dir, "output.mp4"));
        if (size > params.maxOutputBytes) {
          throw new WhatsAppGifTooLargeError(size, params.maxOutputBytes);
        }
      }
      return await workspace.read("output.mp4");
    },
  );
}
