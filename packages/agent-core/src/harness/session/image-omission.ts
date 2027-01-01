import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentMessage } from "../../types.js";

export const IMAGE_OMISSION_CUSTOM_TYPE = "openclaw.image-omission";

export type ImageOmission = {
  id: string;
  savedBytes: number;
  /** Positions of the message's media facts that describe the omitted images. */
  mediaFactIndexes?: number[];
  /** When the images were left out. Reasoning signed before that covers a different history. */
  omittedAt?: number;
};

export function readImageOmissions(entry: unknown): ImageOmission[] {
  const value = asOptionalRecord(entry);
  if (value?.type !== "custom" || value.customType !== IMAGE_OMISSION_CUSTOM_TYPE) {
    return [];
  }
  const omissions = asOptionalRecord(value.data)?.omissions;
  return Array.isArray(omissions)
    ? omissions.flatMap((item: unknown) => {
        const omission = asOptionalRecord(item);
        if (typeof omission?.id !== "string" || typeof omission.savedBytes !== "number") {
          return [];
        }
        const indexes = omission.mediaFactIndexes;
        return [
          {
            id: omission.id,
            savedBytes: omission.savedBytes,
            ...(Array.isArray(indexes) && indexes.every((index) => typeof index === "number")
              ? { mediaFactIndexes: indexes }
              : {}),
          },
        ];
      })
    : [];
}

export function collectImageOmissions(entries: Iterable<unknown>): Map<string, ImageOmission> {
  const omissions = new Map<string, ImageOmission>();
  for (const entry of entries) {
    for (const omission of readImageOmissions(entry)) {
      const omittedAt = Date.parse(String(asOptionalRecord(entry)?.timestamp));
      omissions.set(omission.id, Number.isNaN(omittedAt) ? omission : { ...omission, omittedAt });
    }
  }
  return omissions;
}

const omissionSources = new WeakMap<AgentMessage, WeakRef<AgentMessage>>();

export function readImageOmissionSource(message: AgentMessage): AgentMessage {
  return omissionSources.get(message)?.deref() ?? message;
}

export function omitMessageImages(
  message: AgentMessage,
  omission: Pick<ImageOmission, "mediaFactIndexes" | "omittedAt"> & { id?: string },
): AgentMessage {
  if (
    (message.role !== "user" && message.role !== "toolResult") ||
    (typeof message.content === "string" && !omission.mediaFactIndexes?.length)
  ) {
    return message;
  }
  const { id, mediaFactIndexes, omittedAt } = omission;
  const content =
    typeof message.content === "string"
      ? [{ type: "text" as const, text: message.content }]
      : message.content;
  const inlineImages = content.filter((block) => block.type === "image").length;
  const metadata = asOptionalRecord(Reflect.get(message, "__openclaw"));
  const suppressed = asOptionalRecord(metadata?.mediaImageLayout)?.suppressedFactIndexes;
  const loadedFacts = (mediaFactIndexes ?? []).filter(
    (index) => !Array.isArray(suppressed) || !suppressed.includes(index),
  );
  const attachedImages = Math.max(0, loadedFacts.length - inlineImages);
  if (inlineImages + attachedImages === 0) {
    return message;
  }
  const notice = {
    type: "text" as const,
    text: `[image omitted${id ? `, message ${id}` : ""}]`,
  };
  const projected = {
    ...message,
    ...(omittedAt === undefined ? {} : { imagesOmittedAt: omittedAt }),
    ...(mediaFactIndexes
      ? {
          __openclaw: {
            ...metadata,
            mediaImageLayout: { slots: [], suppressedFactIndexes: mediaFactIndexes },
          },
        }
      : {}),
    content: [
      ...content.map((block) => (block.type === "image" ? notice : block)),
      ...Array.from({ length: attachedImages }, () => notice),
    ],
  };
  omissionSources.set(projected, new WeakRef(message));
  return projected;
}
