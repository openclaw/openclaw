import path from "node:path";
import { tempWorkspace, withTempWorkspace } from "@openclaw/fs-safe/temp";
import { basenameFromAnyPath } from "@openclaw/media-core/file-name";
import { writeExternalFileWithinRoot } from "../infra/fs-safe.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { runFfmpeg } from "./ffmpeg-exec.js";

const DEFAULT_OPUS_SAMPLE_RATE_HZ = 48_000;
const DEFAULT_OPUS_BITRATE = "64k";
const DEFAULT_OPUS_CHANNELS = 1;
const DEFAULT_TEMP_PREFIX = "audio-opus-";
const DEFAULT_OUTPUT_FILE_NAME = "voice.opus";

function normalizeTempPrefix(value?: string): string {
  const sanitized = value?.trim().replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!sanitized || sanitized === "." || sanitized === "..") {
    return DEFAULT_TEMP_PREFIX;
  }
  return sanitized.endsWith("-") ? sanitized : `${sanitized}-`;
}

function normalizeOutputFileName(value?: string): string {
  const baseName = basenameFromAnyPath(value?.trim() || DEFAULT_OUTPUT_FILE_NAME);
  if (/^[a-zA-Z0-9._-]{1,80}$/.test(baseName) && baseName !== "." && baseName !== "..") {
    return baseName;
  }
  return DEFAULT_OUTPUT_FILE_NAME;
}

export async function transcodeAudioBufferToOpus(params: {
  audioBuffer: Buffer;
  inputExtension?: string;
  inputFileName?: string;
  tempPrefix?: string;
  outputFileName?: string;
  timeoutMs?: number;
  sampleRateHz?: number;
  bitrate?: string;
  channels?: number;
  maxDurationSeconds?: number;
}): Promise<Buffer> {
  const maxDurationSeconds = params.maxDurationSeconds;
  if (
    maxDurationSeconds !== undefined &&
    (!Number.isFinite(maxDurationSeconds) || maxDurationSeconds <= 0)
  ) {
    throw new Error("maxDurationSeconds must be a positive finite number");
  }
  return await withTempWorkspace(
    {
      rootDir: resolvePreferredOpenClawTmpDir(),
      prefix: normalizeTempPrefix(params.tempPrefix),
    },
    async (workspace) => {
      const fromExtension = params.inputExtension?.trim();
      const candidate = fromExtension
        ? fromExtension.startsWith(".")
          ? fromExtension
          : `.${fromExtension}`
        : path.extname(params.inputFileName ?? "");
      const normalized = candidate.toLowerCase();
      const inputExtension = /^\.[a-z0-9]{1,12}$/.test(normalized) ? normalized : ".audio";
      const inputPath = await workspace.store.write(`input${inputExtension}`, params.audioBuffer, {
        durable: false,
      });
      const outputFileName = normalizeOutputFileName(params.outputFileName);
      await writeExternalFileWithinRoot({
        rootDir: workspace.dir,
        path: outputFileName,
        write: async (outputPath) => {
          await runFfmpeg(
            [
              "-hide_banner",
              "-loglevel",
              "error",
              "-y",
              "-i",
              inputPath,
              "-vn",
              "-sn",
              "-dn",
              ...(maxDurationSeconds === undefined ? [] : ["-t", String(maxDurationSeconds)]),
              "-c:a",
              "libopus",
              "-b:a",
              params.bitrate ?? DEFAULT_OPUS_BITRATE,
              "-ar",
              String(params.sampleRateHz ?? DEFAULT_OPUS_SAMPLE_RATE_HZ),
              "-ac",
              String(params.channels ?? DEFAULT_OPUS_CHANNELS),
              "-f",
              "opus",
              outputPath,
            ],
            { timeoutMs: params.timeoutMs },
          );
        },
      });
      return await workspace.read(outputFileName);
    },
  );
}

const MODEL_AUDIO_MAX_DURATION_SECS = 3 * 60 * 60;

function detectModelAudioFormat(buffer: Buffer): string | undefined {
  const ascii = (start: number, end: number) => buffer.toString("latin1", start, end);
  const head = ascii(0, 4);
  if (head === "OggS") {
    return "ogg";
  }
  if (ascii(4, 8) === "ftyp") {
    return "mov";
  }
  if (head === "fLaC") {
    return "flac";
  }
  if (head === "RIFF" && ascii(8, 12) === "WAVE") {
    return "wav";
  }
  if (head === "caff") {
    return "caf";
  }
  if (head === "FORM" && /^AIF[FC]$/.test(ascii(8, 12))) {
    return "aiff";
  }
  if (ascii(0, 5) === "#!AMR") {
    return "amr";
  }
  if (buffer.length >= 4 && buffer.readUInt32BE(0) === 0x1a45dfa3) {
    return "matroska";
  }
  if (head.startsWith("ID3")) {
    return "mp3";
  }
  if (buffer[0] === 0xff && ((buffer[1] ?? 0) & 0xe0) === 0xe0) {
    return ((buffer[1] ?? 0) & 0x06) === 0 ? "aac" : "mp3";
  }
  return undefined;
}

export async function transcodeAudioBufferForModel(params: {
  audioBuffer: Buffer;
  maxBytes: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ buffer: Buffer; contentType: "audio/mpeg" | "audio/wav" }> {
  const { audioBuffer, maxBytes, signal } = params;
  const inputFormat = detectModelAudioFormat(audioBuffer);
  if (!inputFormat) {
    throw new Error("unsupported audio container");
  }
  return await withTempWorkspace(
    { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "audio-model-" },
    async (workspace) => {
      const inputPath = await workspace.store.write("input.audio", audioBuffer, {
        durable: false,
      });
      const encode = async (outputFileName: string, codec: string[]) => {
        signal?.throwIfAborted();
        await writeExternalFileWithinRoot({
          rootDir: workspace.dir,
          path: outputFileName,
          write: async (outputPath) => {
            await runFfmpeg(
              [
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-protocol_whitelist",
                "file",
                "-f",
                inputFormat,
                "-i",
                inputPath,
                "-map",
                "0:a:0",
                "-map_metadata",
                "-1",
                "-t",
                String(MODEL_AUDIO_MAX_DURATION_SECS),
                "-ac",
                "1",
                ...codec,
                "-fs",
                String(maxBytes + 1),
                outputPath,
              ],
              { timeoutMs: params.timeoutMs, signal },
            );
          },
        });
        signal?.throwIfAborted();
        const encoded = await workspace.read(outputFileName);
        if (encoded.length >= maxBytes) {
          throw new Error("converted audio exceeds the size limit");
        }
        return encoded;
      };
      try {
        const buffer = await encode("audio.mp3", [
          "-ar",
          "24000",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "64k",
          "-f",
          "mp3",
        ]);
        return { buffer, contentType: "audio/mpeg" };
      } catch {
        signal?.throwIfAborted();
        const buffer = await encode("audio.wav", [
          "-ar",
          "16000",
          "-c:a",
          "pcm_s16le",
          "-f",
          "wav",
        ]);
        return { buffer, contentType: "audio/wav" };
      }
    },
  );
}

type AudioContainerTranscodeOutcome =
  | { ok: true; buffer: Buffer }
  | {
      ok: false;
      reason:
        | "platform-unsupported"
        | "invalid-extension"
        | "noop-same-container"
        | "no-recipe"
        | "transcoder-failed";
      detail?: string;
    };

export async function transcodeAudioBuffer(params: {
  audioBuffer: Buffer;
  sourceExtension: string;
  targetExtension: string;
  timeoutMs?: number;
}): Promise<AudioContainerTranscodeOutcome> {
  const source = normalizeContainerExt(params.sourceExtension);
  const target = normalizeContainerExt(params.targetExtension);
  if (!source || !target) {
    return { ok: false, reason: "invalid-extension" };
  }
  if (source === target) {
    return { ok: false, reason: "noop-same-container" };
  }
  if (target !== "caf") {
    return { ok: false, reason: "no-recipe" };
  }
  if (process.platform !== "darwin") {
    return { ok: false, reason: "platform-unsupported" };
  }

  const tmp = await tempWorkspace({
    rootDir: resolvePreferredOpenClawTmpDir(),
    prefix: "tts-transcode-",
  });
  try {
    const inPath = await tmp.store.write(`in.${source}`, params.audioBuffer, { durable: false });
    const outPath = tmp.path(`out.${target}`);
    const failure = await runAfconvert(
      ["-f", "caff", "-d", "opus@24000", "-c", "1", inPath, outPath],
      params.timeoutMs ?? 5000,
    );
    if (failure !== undefined) {
      return { ok: false, reason: "transcoder-failed", detail: failure };
    }
    return { ok: true, buffer: await tmp.read(`out.${target}`) };
  } catch (err) {
    return { ok: false, reason: "transcoder-failed", detail: (err as Error).message };
  } finally {
    await tmp.cleanup();
  }
}

function normalizeContainerExt(ext: string): string | undefined {
  const trimmed = ext.trim().toLowerCase().replace(/^\./, "");
  return /^[a-z0-9]{1,12}$/.test(trimmed) ? trimmed : undefined;
}

async function runAfconvert(args: string[], timeoutMs: number): Promise<string | undefined> {
  try {
    const result = await runCommandWithTimeout(["/usr/bin/afconvert", ...args], {
      maxOutputBytes: 1024,
      timeoutMs,
    });
    if (result.termination === "timeout") {
      return `timeout-${timeoutMs}ms`;
    }
    return result.code === 0 ? undefined : `exit-${result.code ?? "unknown"}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
