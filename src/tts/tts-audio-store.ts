import { mimeTypeFromFilePath } from "@openclaw/media-core/mime";
import { resolveGeneratedMediaMaxBytes } from "../media/configured-max-bytes.js";
import { saveMediaBuffer } from "../media/store.js";
import type { TtsAudioPersistence } from "./tts-synthesis.js";

const TTS_MEDIA_SUBDIR = "tool-speech-synthesis";

export const persistTtsAudioToMediaStore: TtsAudioPersistence = async ({
  audioBuffer,
  cfg,
  fileExtension,
  signal,
}) => {
  const originalFilename = `voice${fileExtension}`;
  const saved = await saveMediaBuffer(
    audioBuffer,
    mimeTypeFromFilePath(originalFilename),
    TTS_MEDIA_SUBDIR,
    resolveGeneratedMediaMaxBytes(cfg, "audio"),
    originalFilename,
    undefined,
    signal ? { assertCommitAllowed: () => signal.throwIfAborted() } : undefined,
  );
  return saved.path;
};
