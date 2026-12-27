import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { MediaAttachment } from "../../packages/media-understanding-common/src/types.js";
import type { RuntimeMsgContext as MsgContext, TemplateContext } from "../auto-reply/templating.js";
import { hasErrnoCode } from "../infra/errno.js";
import { writeExternalFileWithinRoot } from "../infra/fs-safe.js";
import { runFfmpeg } from "../media/media-services.js";
import { AudioSharingUnavailableError } from "./audio-transcription-cache.js";

// Ignore metadata and banners: only output diagnostics justify another conversion.
const FFMPEG_OUTPUT_FULL =
  /^(?:\[[^\r\n\]]+\] *)?(?:error (?:writing|closing|opening output|muxing)|could not write header|av_interleaved_write_frame\(\))[^\r\n]*: (?:no space left on device|disk quota exceeded)/im;

export async function prepareCliAudioInput({
  command,
  attachmentPath,
  outputDir,
  pinnedAudio,
  assertCurrent,
}: {
  command: string;
  attachmentPath: string;
  outputDir: string;
  pinnedAudio?: Buffer;
  assertCurrent: () => void;
}): Promise<string> {
  let mediaPath = attachmentPath;
  if (pinnedAudio) {
    mediaPath = path.join(outputDir, "audio" + path.extname(attachmentPath));
    try {
      await fs.writeFile(mediaPath, pinnedAudio, { flag: "wx", mode: 0o600 });
    } catch (cause) {
      throw new AudioSharingUnavailableError("Could not stage shared audio", { cause });
    }
  }
  if (
    path.parse(command).name === "whisper-cli" &&
    normalizeLowercaseStringOrEmpty(path.extname(attachmentPath)) !== ".wav"
  ) {
    const wavPath = path.join(outputDir, `${path.parse(mediaPath).name}.wav`);
    await writeExternalFileWithinRoot({
      rootDir: outputDir,
      path: path.basename(wavPath),
      write: async (outputPath) => {
        assertCurrent();
        await runFfmpeg([
          "-y",
          "-i",
          mediaPath,
          "-ac",
          "1",
          "-ar",
          "16000",
          "-c:a",
          "pcm_s16le",
          "-f",
          "wav",
          outputPath,
        ]);
      },
    }).catch((cause: unknown) => {
      // FFmpeg reports a full volume on stderr, while output staging can fail with errno.
      const stderr = asOptionalRecord(cause)?.stderr;
      if (
        pinnedAudio &&
        (hasErrnoCode(cause, "ENOSPC") ||
          hasErrnoCode(cause, "EDQUOT") ||
          (typeof stderr === "string" && FFMPEG_OUTPUT_FULL.test(stderr)))
      ) {
        throw new AudioSharingUnavailableError("Insufficient space for shared WAV", { cause });
      }
      throw cause;
    });
    mediaPath = wavPath;
  }
  return mediaPath;
}

export function cliTemplateContext(
  params: { ctx: MsgContext; attachment: MediaAttachment },
  {
    mediaPath,
    outputDir,
    outputBase,
    prompt,
    language,
    maxChars,
  }: {
    mediaPath: string;
    outputDir: string;
    outputBase: string;
    prompt: string;
    language?: string;
    maxChars?: number;
  },
): TemplateContext & Record<string, unknown> {
  const { ctx } = params;
  const templCtx: TemplateContext & Record<string, unknown> = {
    ...ctx,
    AttachmentPath: mediaPath,
    AttachmentUrl: params.attachment.url ?? params.attachment.path ?? mediaPath,
    AttachmentContentType: params.attachment.mime,
    AttachmentDir: path.dirname(mediaPath),
    AttachmentIndex: params.attachment.index,
    MediaPath: mediaPath,
    MediaUrl: params.attachment.url ?? params.attachment.path ?? mediaPath,
    MediaType: params.attachment.mime,
    MediaDir: path.dirname(mediaPath),
    OutputDir: outputDir,
    OutputBase: outputBase,
    Prompt: prompt,
    ...(language ? { Language: language } : {}),
    MaxChars: maxChars,
  };
  for (const key of [
    "MediaPaths",
    "MediaUrls",
    "MediaTypes",
    "MediaWorkspaceDir",
    "MediaTranscribedIndexes",
    "MediaStaged",
  ]) {
    delete templCtx[key];
  }

  return templCtx;
}
