import fs from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { MediaUnderstandingSkipError } from "../../packages/media-understanding-common/src/errors.js";
import type { MediaAttachment } from "../../packages/media-understanding-common/src/types.js";
import type { RuntimeMsgContext as MsgContext, TemplateContext } from "../auto-reply/templating.js";
import { hasErrnoCode } from "../infra/errno.js";
import { writeExternalFileWithinRoot } from "../infra/fs-safe.js";
import { MEDIA_FFMPEG_TIMEOUT_MS } from "../media/ffmpeg-limits.js";
import { runFfmpeg } from "../media/media-services.js";
import { remainingMonotonicMs } from "../shared/monotonic-time.js";
import { AudioSharingUnavailableError } from "./audio-transcription-cache.js";

function ffmpegOutputFull(stderr: unknown, outputPath: string | undefined): boolean {
  if (typeof stderr !== "string" || !outputPath) {
    return false;
  }
  // Only CR/LF delimit diagnostics. Unicode separators can occur inside metadata.
  const lines = stripVTControlCharacters(stderr).split(/[\r\n]+/);
  return lines.some((line) => {
    const diagnostic = /: (?:no space left on device|disk quota exceeded)$/i.exec(line);
    if (!diagnostic) {
      return false;
    }
    // Older FFmpeg reports only the failing path. Never retry an input error.
    const source = line.slice(0, diagnostic.index);
    return (
      source === outputPath ||
      /^(?:\[[^\]]+\] *)?(?:error (?:writing|closing|opening output|muxing)|could not write header|av_interleaved_write_frame\(\))/i.test(
        source,
      )
    );
  });
}

export function cliTimeoutMs(timeoutMs: number, retryDeadline?: number): number {
  if (retryDeadline === undefined) {
    return timeoutMs;
  }
  const remaining = Math.floor(remainingMonotonicMs(retryDeadline));
  if (remaining <= 0) {
    throw new MediaUnderstandingSkipError("timeout", "Shared audio CLI timeout exhausted");
  }
  return Math.min(timeoutMs, remaining);
}

export async function prepareCliAudioInput({
  command,
  attachmentPath,
  outputDir,
  pinnedAudio,
  retryDeadline,
  assertCurrent,
}: {
  command: string;
  attachmentPath: string;
  outputDir: string;
  pinnedAudio?: Buffer;
  retryDeadline?: number;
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
    let stagingPath: string | undefined;
    await writeExternalFileWithinRoot({
      rootDir: outputDir,
      path: path.basename(wavPath),
      write: async (outputPath) => {
        assertCurrent();
        stagingPath = outputPath;
        await runFfmpeg(
          [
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
          ],
          { timeoutMs: cliTimeoutMs(MEDIA_FFMPEG_TIMEOUT_MS, retryDeadline) },
        );
      },
    }).catch((cause: unknown) => {
      // FFmpeg reports a full volume on stderr, while output staging can fail with errno.
      if (
        pinnedAudio &&
        (hasErrnoCode(cause, "ENOSPC") ||
          hasErrnoCode(cause, "EDQUOT") ||
          ffmpegOutputFull(asOptionalRecord(cause)?.stderr, stagingPath))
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
