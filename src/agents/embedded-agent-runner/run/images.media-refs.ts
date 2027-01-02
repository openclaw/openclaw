import { buildInboundMediaNoteProjection } from "../../../auto-reply/media-note.js";
import {
  asOrdinaryAudioUpload,
  isImageMediaFact,
  normalizeMediaFacts,
  type MediaFact,
} from "../../../media/media-facts.js";
import { formatAudioTranscriptForAgent } from "../../../shared/audio-transcript.js";
import { resolveMediaFactLocalRef, type MediaFileRef } from "../../media-fact-local-ref.js";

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

export function audioUploadText(
  fact: MediaFact,
  transcripts?: ReadonlyMap<string, string>,
): string | undefined {
  const ref = fact.nativeAudio && fact.audioUpload && resolveMediaFactLocalRef(fact);
  if (!ref || ref.type !== "media-uri") {
    return undefined;
  }
  const transcript = transcripts?.get(ref.raw);
  return transcript
    ? formatAudioTranscriptForAgent(transcript)
    : buildInboundMediaNoteProjection({
        media: [{ ...asOrdinaryAudioUpload(fact), path: ref.raw, url: ref.raw }],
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
