import { kindFromMime, type MediaKind, normalizeMimeType } from "@openclaw/media-core/constants";
import {
  asFiniteNumberInRange,
  asPositiveSafeInteger as normalizePositiveInteger,
} from "@openclaw/normalization-core/number-coercion";
import { asNonArrayRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export const ORIGINAL_AUDIO_FACT = Symbol.for("openclaw.originalAudioFact");

export type MediaFact = {
  [ORIGINAL_AUDIO_FACT]?: MediaFact;
  path?: string;
  url?: string;
  contentType?: string;
  kind?: MediaKind;
  fileName?: string;
  origin?: "paste" | "file";
  sizeBytes?: number;
  durationMs?: number;
  width?: number;
  height?: number;
  nativeAudio?: true;
  audioUpload?: true;
  audioTurnOnly?: true;
  /** Upload preflight selected the batch already, even if this file has no text. */
  audioSelectionComplete?: true;
  audioCaption?: string;
  transcribed?: boolean;
  messageId?: string;
  source?: "quote";
  replyTarget?: boolean;
  workspaceDir?: string;
  staged?: boolean;
  hydrationSuppressed?: boolean;
  unresolvedThisTurn?: boolean;
};

export type MediaFactInput = {
  [Key in keyof MediaFact]?: MediaFact[Key] | null;
};

export function readPersistedMediaFacts(message: object): MediaFact[] | undefined {
  const media = readPersistedMediaFactInputs(message);
  return media?.map((entry, index) => normalizeMediaFact<MediaFactInput>(entry, index));
}

export function readPersistedMediaFactInputs(
  message: object,
): Array<MediaFactInput | null> | undefined {
  const metadata = asNonArrayRecord(asNonArrayRecord(message)["__openclaw"]);
  return Array.isArray(metadata.media) ? metadata.media : undefined;
}

export function isGenericBinaryMediaContentType(contentType?: string | null): boolean {
  const normalizedContentType = normalizeMimeType(contentType);
  return (
    normalizedContentType === "application/octet-stream" ||
    normalizedContentType === "binary/octet-stream"
  );
}

type MediaFactDefaults<TInput extends MediaFactInput = MediaFactInput> = {
  kind?: MediaKind;
  messageId?: string;
  workspaceDir?: string;
  transcribed?: (media: TInput, index: number) => boolean;
};

export function normalizeMediaFact<TInput extends MediaFactInput>(
  media: TInput | null,
  index: number,
  defaults: MediaFactDefaults<TInput> = {},
): MediaFact {
  const entry = isRecord(media) ? media : undefined;
  const input: MediaFactInput = entry ?? {};
  const workspaceDir = normalizeOptionalString(input.workspaceDir) ?? defaults.workspaceDir;
  const contentType = normalizeOptionalString(input.contentType);
  const durationMs = normalizePositiveInteger(input.durationMs);
  const width = normalizePositiveInteger(input.width);
  const height = normalizePositiveInteger(input.height);
  return {
    path: normalizeOptionalString(input.path),
    url: normalizeOptionalString(input.url),
    contentType,
    kind:
      (typeof input.kind === "string" ? input.kind : undefined) ??
      defaults.kind ??
      (isGenericBinaryMediaContentType(contentType) ? undefined : kindFromMime(contentType)),
    fileName: normalizeOptionalString(input.fileName),
    ...(input.origin === "paste" || input.origin === "file" ? { origin: input.origin } : {}),
    sizeBytes: asFiniteNumberInRange(input.sizeBytes, { min: 0 }),
    ...(durationMs ? { durationMs } : {}),
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(input.nativeAudio === true ? { nativeAudio: true as const } : {}),
    ...(input.audioUpload === true ? { audioUpload: true as const } : {}),
    ...(input[ORIGINAL_AUDIO_FACT] ? { [ORIGINAL_AUDIO_FACT]: input[ORIGINAL_AUDIO_FACT] } : {}),
    ...(input.audioSelectionComplete === true ? { audioSelectionComplete: true as const } : {}),
    ...(input.audioTurnOnly === true ? { audioTurnOnly: true as const } : {}),
    ...(input.audioCaption ? { audioCaption: normalizeOptionalString(input.audioCaption) } : {}),
    transcribed:
      input.transcribed === true ||
      (entry !== undefined && defaults.transcribed?.(entry, index) === true),
    messageId: normalizeOptionalString(input.messageId) ?? defaults.messageId,
    ...(input.source === "quote" ? { source: "quote" } : {}),
    ...(typeof input.replyTarget === "boolean" ? { replyTarget: input.replyTarget } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(input.staged === true ? { staged: true } : {}),
    ...(input.hydrationSuppressed === true ? { hydrationSuppressed: true } : {}),
  };
}

export function normalizeMediaFacts<TInput extends MediaFactInput>(
  media: readonly TInput[] | null | undefined,
  defaults: MediaFactDefaults<TInput> = {},
): MediaFact[] {
  return Array.isArray(media)
    ? media.map((entry, index) => normalizeMediaFact(entry, index, defaults))
    : [];
}

export function isRecordedAudioFact(fact: MediaFact): boolean {
  return fact.nativeAudio === true && !fact.audioUpload;
}
