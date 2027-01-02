import { trySafeFileURLToPath } from "@openclaw/fs-safe/advanced";
import {
  buildInboundMediaNoteProjection,
  normalizeManagedInboundMediaRef,
} from "../../../auto-reply/media-note.js";
import {
  asOrdinaryAudioUpload,
  isImageMediaFact,
  normalizeMediaFacts,
  ORIGINAL_AUDIO_FACT,
  type MediaFact,
} from "../../../media/media-facts.js";
import { formatAudioTranscriptForAgent } from "../../../shared/audio-transcript.js";
import { resolveUserPath } from "../../../utils.js";

const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:[\\/]/;

export type MediaFileRef = {
  raw: string;
  type: "path" | "media-uri";
  resolved: string;
  staged?: boolean;
};

export type MediaImageRef = MediaFileRef & {
  aliases: string[];
  detect?: boolean;
  factIndex: number;
  hydrate: boolean;
  workspaceDir?: string;
};

export function isOpenClawCliImageCachePath(filePath: string): boolean {
  const parts = filePath.replaceAll("\\", "/").split("/");
  return parts.some((part, index) => {
    if (part === ".openclaw-cli-images") {
      return true;
    }
    const parent = parts[index - 1] ?? "";
    return part === "openclaw-cli-images" && /^openclaw(?:-\d+)?$/.test(parent);
  });
}

export function resolveMediaFactLocalRef(fact: MediaFact): MediaFileRef | undefined {
  const mediaUri =
    (fact.staged || fact.workspaceDir) && fact.path && !fact.path.startsWith("media://")
      ? undefined
      : [fact.url, fact.path].find((value) => value?.startsWith("media://inbound/"));
  const identity = mediaUri ?? fact.path ?? fact.url;
  if (!identity) {
    return undefined;
  }
  let resolved = mediaUri;
  if (!resolved && /^file:/i.test(identity)) {
    resolved = trySafeFileURLToPath(identity);
  } else if (
    !resolved &&
    (!URL_SCHEME_PATTERN.test(identity) || WINDOWS_DRIVE_PATH_PATTERN.test(identity))
  ) {
    resolved = identity;
  }
  if (!resolved) {
    return undefined;
  }
  return {
    raw: identity,
    type: mediaUri ? "media-uri" : "path",
    resolved: resolved.startsWith("~") ? resolveUserPath(resolved) : resolved,
    ...(fact.staged === true ? { staged: true } : {}),
  };
}

export function audioUploadText(
  fact: MediaFact,
  transcripts?: ReadonlyMap<string, string>,
): string | undefined {
  if (!fact.nativeAudio || !fact.audioUpload || fact.transcribed) {
    return undefined;
  }
  const original = fact[ORIGINAL_AUDIO_FACT] ?? fact;
  const ref = resolveMediaFactLocalRef(original);
  const uri = ref && normalizeManagedInboundMediaRef(ref.resolved);
  if (!uri?.startsWith("media://inbound/")) {
    // Conversion replaced the ordinary note of a remote or unmanaged local attachment: restore it.
    return original !== fact
      ? buildInboundMediaNoteProjection({ media: [asOrdinaryAudioUpload(original)] }).text
      : undefined;
  }
  const transcript = transcripts?.get(uri);
  return transcript
    ? formatAudioTranscriptForAgent(transcript)
    : buildInboundMediaNoteProjection({
        media: [{ ...asOrdinaryAudioUpload(original), path: uri, url: uri }],
      }).text;
}

export function mediaFactToImageRef(fact: MediaFact, factIndex: number): MediaImageRef | undefined {
  if (!isImageMediaFact(fact)) {
    return undefined;
  }
  const localRef = resolveMediaFactLocalRef(fact);
  const identity = localRef?.raw ?? fact.path ?? fact.url;
  if (!identity && fact.hydrationSuppressed !== true) {
    return undefined;
  }
  const usableRef =
    localRef && !isOpenClawCliImageCachePath(localRef.resolved) ? localRef : undefined;
  return {
    ...(usableRef ?? { raw: identity ?? "", type: "path", resolved: identity ?? "" }),
    aliases: [fact.path, fact.url, usableRef?.resolved].filter((value): value is string =>
      Boolean(value),
    ),
    ...(!usableRef ? { detect: false } : {}),
    factIndex,
    hydrate: Boolean(usableRef) && fact.hydrationSuppressed !== true,
    ...(fact.workspaceDir ? { workspaceDir: fact.workspaceDir } : {}),
  };
}

export function hasHydratableMediaImages(media?: readonly MediaFact[]): boolean {
  return normalizeMediaFacts(media)
    .map(mediaFactToImageRef)
    .some((ref) => ref?.hydrate === true);
}
