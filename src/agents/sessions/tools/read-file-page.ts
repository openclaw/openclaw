import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import { root } from "@openclaw/fs-safe";
import { readFileWindowFully } from "@openclaw/fs-safe/advanced";
import { isNativeAudioMime, MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { FILE_TYPE_SNIFF_MAX_BYTES } from "@openclaw/media-core/mime";
import { createWindowsTextFileDecoder } from "../../../infra/windows-encoding.js";
import { openSkillReadRoot, type SkillReadPath } from "../../../skills/runtime/resource-root.js";
import { detectSupportedImageMimeType } from "../../utils/mime.js";
import { classifyReadAttachment } from "./read-audio.js";
import { createReadTextCapture, type ReadTextCapture } from "./read-text-capture.js";
import { DEFAULT_MAX_LINES } from "./truncate.js";

export type ReadFilePageParams = Pick<
  Parameters<typeof createReadTextCapture>[0],
  "offset" | "cursor" | "limit" | "maxChars"
> & { audioLimit?: number; allowOgg?: boolean; skillRoot?: SkillReadPath; verifySource?: boolean };
export type ReadFilePage = {
  buffer: Buffer;
  omittedAudioBytes?: number;
  text?: ReadTextCapture;
  version?: string;
  sha256?: string;
};

export async function captureReadFilePage(
  filePath: string,
  params: ReadFilePageParams,
  signal?: AbortSignal,
  reserveAudio?: (size: number) => boolean,
): Promise<ReadFilePage> {
  signal?.throwIfAborted();
  const directory = params.skillRoot
    ? await openSkillReadRoot(params.skillRoot)
    : await root(dirname(filePath));
  const opened = await directory.open(params.skillRoot?.relativePath ?? basename(filePath), {
    symlinks: "follow-parents-within-root",
    hardlinks: params.skillRoot ? "reject" : "allow",
  });
  try {
    const stat = params.verifySource ? await opened.handle.stat({ bigint: true }) : undefined;
    const version = stat && [stat.dev, stat.ino, stat.size, stat.ctimeNs].join("/");
    const prefix = Buffer.allocUnsafe(FILE_TYPE_SNIFF_MAX_BYTES);
    const count = await readFileWindowFully(opened.handle, prefix, 0, { signal });
    const buffer = prefix.subarray(0, count);
    if (buffer.length < FILE_TYPE_SNIFF_MAX_BYTES) {
      return { buffer };
    }
    const mime = detectSupportedImageMimeType(buffer);
    const attachment = mime ? undefined : await classifyReadAttachment(buffer);
    if (mime || attachment?.class === "image") {
      return { buffer: await opened.handle.readFile() };
    }
    if (attachment?.class === "audio") {
      if (
        params.audioLimit === undefined ||
        (!isNativeAudioMime(attachment.mime) &&
          !(params.allowOgg && attachment.mime === "audio/ogg"))
      ) {
        return { buffer };
      }
      const { size } = opened.stat;
      if (size > Math.min(MAX_AUDIO_BYTES, params.audioLimit) || reserveAudio?.(size) === false) {
        return { buffer, omittedAudioBytes: size };
      }
      const audio = Buffer.allocUnsafe(size + 1);
      buffer.copy(audio);
      const end =
        count +
        (await readFileWindowFully(opened.handle, audio.subarray(count), count, { signal }));
      if (end !== size) {
        throw new Error("Audio file changed during read; retry the read.");
      }
      return { buffer: audio.subarray(0, size) };
    }
    if (
      attachment?.class === "document" ||
      attachment?.class === "archive" ||
      attachment?.mime === "video/webm"
    ) {
      return { buffer };
    }
    const decoder = createWindowsTextFileDecoder({ prefix: buffer, complete: false });
    const selected = createReadTextCapture({
      ...params,
      stopEarly: true,
      maxLines: DEFAULT_MAX_LINES,
    });
    let firstText = true;
    const decode = (chunk?: Buffer) => {
      let text = decoder.decode(chunk, chunk === undefined ? undefined : { stream: true });
      if (firstText && text.length > 0) {
        firstText = false;
        text = text.startsWith("\uFEFF") ? text.slice(1) : text;
      }
      return selected.write(text);
    };
    const digest = params.verifySource ? createHash("sha256") : undefined;
    let position = 0;
    let complete = true;
    const window = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      signal?.throwIfAborted();
      const chunk =
        position < buffer.length
          ? buffer.subarray(position, Math.min(position + 64 * 1024, buffer.length))
          : window.subarray(
              0,
              await readFileWindowFully(opened.handle, window, position, { signal }),
            );
      if (chunk.length === 0) {
        break;
      }
      digest?.update(chunk);
      position += chunk.length;
      if (!decode(chunk)) {
        complete =
          digest !== undefined &&
          position >= buffer.length &&
          (await readFileWindowFully(opened.handle, window.subarray(0, 1), position, {
            signal,
          })) === 0;
        break;
      }
    }
    if (complete) {
      decode();
    }
    return {
      buffer,
      text: selected.finish(complete),
      ...(version ? { version, sha256: complete ? digest?.digest("hex") : undefined } : {}),
    };
  } finally {
    await opened.handle.close();
  }
}
