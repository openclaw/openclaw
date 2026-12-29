import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { ImageContent, UserMessage } from "../../../llm/types.js";
import { isImageMediaFact, type MediaFact } from "../../../media/media-facts.js";
import type { AgentRunSessionTarget } from "../../run-session-target.types.js";
import type { ImageOmissionReason } from "../../tool-images.js";

export type PromptImageFailureReason =
  | ImageOmissionReason
  | "no image available from source"
  | "HEIC conversion failed";
export type ImageAdmission = (image: ImageContent, part: number | null) => boolean | "resized";
export type RecordHeicConversion = (
  source: ImageContent,
  jpeg: ImageContent,
  variant?: "legacy" | "resized",
) => void;

type ImageResolution = {
  nativeOnlyHeic?: Map<number, string>;
  images: ImageContent[];
  imageFactIndexes: (number | null)[];
  failedMediaCount: number;
  failedHeicParts?: (number | null)[];
  failedMediaReasons?: PromptImageFailureReason[];
};
type ImageDecision = {
  nativeOnlyHeic?: Map<number, string>;
  media: Map<number, MediaFact>;
  hashes: Map<number | null, Set<string>>;
  converted: Set<string>;
  resized: Set<string>;
  pendingHeic?: Pick<ImageResolution, "failedHeicParts" | "failedMediaReasons">;
  includedCount: number;
  failedMediaCount: number;
  failedMediaReasons?: ImageResolution["failedMediaReasons"];
};

const MAX_IMAGE_DECISION_SESSIONS = 1_000;
const sessions = new Map<string, Map<string, ImageDecision>>();

export function promptImageSessionKey(params: {
  sessionId: string;
  agentId?: string;
  sessionTarget?: AgentRunSessionTarget;
  workspaceDir: string;
}): string {
  return JSON.stringify([
    params.sessionTarget?.storePath,
    params.sessionTarget?.agentId ?? params.agentId,
    params.sessionId,
    params.workspaceDir,
  ]);
}

export function imageHash(image: ImageContent): string {
  return sha256Hex(`${image.mimeType}\0${image.data}`);
}

export async function resolvePromptImageDecisions(params: {
  responsesRoute?: boolean;
  responsesProjection?: boolean;
  sessionKey: string;
  message: UserMessage;
  messageIndex: number;
  media: readonly MediaFact[];
  existingImages: ImageContent[];
  load: (
    media: readonly MediaFact[],
    existingImages: ImageContent[],
    previouslyIncluded?: ImageAdmission,
    onHeicConversion?: RecordHeicConversion,
  ) => Promise<ImageResolution>;
}): Promise<ImageResolution> {
  const key = JSON.stringify([
    Reflect.get(params.message, "idempotencyKey") ?? [
      params.message.timestamp ?? params.messageIndex,
      params.media.map((fact) => fact.url ?? fact.path ?? null),
    ],
  ]);
  const decisions = sessions.get(params.sessionKey) ?? new Map<string, ImageDecision>();
  sessions.delete(params.sessionKey);
  sessions.set(params.sessionKey, decisions);
  if (sessions.size > MAX_IMAGE_DECISION_SESSIONS) {
    for (const oldest of sessions.keys()) {
      sessions.delete(oldest);
      break;
    }
  }
  const previous = decisions.get(key);
  const nativeOnly = params.responsesRoute ? undefined : previous?.nativeOnlyHeic;
  const sources = new Map<ImageContent, { hash: string; verified: boolean; resized: boolean }>();
  const result = await params.load(
    previous
      ? params.media.map((fact, index) =>
          isImageMediaFact(fact)
            ? {
                ...(previous.media.get(index) ?? fact),
                hydrationSuppressed:
                  fact.hydrationSuppressed === true ||
                  (!previous.hashes.has(index) && !nativeOnly?.has(index)),
              }
            : fact,
        )
      : params.media,
    params.existingImages,
    previous
      ? (image, part) => {
          const hash = imageHash(image);
          if (!previous.hashes.get(part)?.has(hash)) {
            return false;
          }
          return previous.resized.has(`${part}:${hash}`) ? "resized" : true;
        }
      : undefined,
    (source, jpeg, variant) =>
      sources.set(jpeg, {
        hash: imageHash(source),
        verified: variant !== "legacy",
        resized: variant === "resized",
      }),
  );
  if (!previous) {
    const hashes = new Map<number | null, Set<string>>();
    const converted = new Set<string>();
    const resized = new Set<string>();
    result.images.forEach((image, index) => {
      const part = result.imageFactIndexes[index] ?? null;
      const values = hashes.get(part) ?? new Set<string>();
      const hash = imageHash(image);
      values.add(hash);
      const source = sources.get(image);
      if (source) {
        values.add(source.hash);
        if (source.verified) {
          converted.add(`${part}:${source.hash}`);
        }
        if (source.resized) {
          resized.add(`${part}:${hash}`);
        }
      }
      hashes.set(part, values);
    });
    const media = new Map(
      params.media.flatMap((fact, index) =>
        isImageMediaFact(fact) && (hashes.has(index) || result.nativeOnlyHeic?.has(index))
          ? [[index, fact] as const]
          : [],
      ),
    );
    decisions.set(key, {
      nativeOnlyHeic: result.nativeOnlyHeic,
      media,
      hashes,
      converted,
      resized,
      includedCount: result.images.length,
      failedMediaCount: result.failedMediaCount,
      failedMediaReasons: result.failedMediaReasons,
    });
    return result;
  }
  const images: ImageContent[] = [];
  const imageFactIndexes: (number | null)[] = [];
  result.images.forEach((image, index) => {
    const part = result.imageFactIndexes[index] ?? null;
    const allowed = previous.hashes.get(part);
    const hash = imageHash(image);
    const source = sources.get(image);
    if (
      source?.verified &&
      allowed?.has(source.hash) &&
      !previous.converted.has(`${part}:${source.hash}`)
    ) {
      allowed.add(hash);
      previous.converted.add(`${part}:${source.hash}`);
      if (source.resized) {
        previous.resized.add(`${part}:${hash}`);
      }
    }
    if (allowed?.has(hash) || (part !== null && nativeOnly?.get(part) === hash)) {
      images.push(image);
      imageFactIndexes.push(part);
    }
  });
  const retainedParts = new Set(imageFactIndexes);
  const failed = result.failedHeicParts?.length
    ? { failedHeicParts: result.failedHeicParts, failedMediaReasons: result.failedMediaReasons }
    : params.responsesProjection
      ? previous.pendingHeic
      : undefined;
  previous.pendingHeic = failed;
  for (const part of failed?.failedHeicParts ?? []) {
    retainedParts.add(part);
  }
  for (const part of previous.hashes.keys()) {
    if (!retainedParts.has(part)) {
      previous.hashes.delete(part);
    }
  }
  return {
    images,
    imageFactIndexes,
    failedMediaReasons:
      failed?.failedMediaReasons ?? previous.failedMediaReasons ?? result.failedMediaReasons,
    failedMediaCount: Math.max(
      0,
      previous.failedMediaCount + previous.includedCount - images.length,
    ),
  };
}
