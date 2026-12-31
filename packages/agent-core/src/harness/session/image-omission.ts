import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentMessage } from "../../types.js";

/** Marks earlier images that the model no longer receives. The stored messages keep them. */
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

export function omitMessageImages(
  message: AgentMessage,
  omission: Pick<ImageOmission, "mediaFactIndexes" | "omittedAt"> & { id?: string },
): AgentMessage {
  if (
    (message.role !== "user" && message.role !== "toolResult") ||
    typeof message.content === "string" ||
    !message.content.some((block) => block.type === "image")
  ) {
    return message;
  }
  const { id, mediaFactIndexes, omittedAt } = omission;
  return {
    ...message,
    ...(omittedAt === undefined ? {} : { imagesOmittedAt: omittedAt }),
    ...(mediaFactIndexes
      ? {
          __openclaw: {
            ...asOptionalRecord(Reflect.get(message, "__openclaw")),
            mediaImageLayout: { slots: [], suppressedFactIndexes: mediaFactIndexes },
          },
        }
      : {}),
    content: message.content.map((block) =>
      block.type === "image"
        ? { type: "text" as const, text: `[image omitted${id ? `, message ${id}` : ""}]` }
        : block,
    ),
  };
}
