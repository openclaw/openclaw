import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AudioContent, VideoContent } from "../provider-types.js";

export const GOOGLE_VIDEO_SLOT_OMISSION = "(video omitted: native video slot unavailable)";
export type GoogleVideoSlots<T extends VideoContent | AudioContent = VideoContent> = Map<
  Record<string, unknown>,
  T
>;

export function createGoogleVideoPlaceholder<
  T extends { text: string },
  Media extends VideoContent | AudioContent,
>(media: Media, slots: GoogleVideoSlots<Media> | undefined, placeholder: T): T {
  slots?.set(placeholder, media);
  return placeholder;
}

/** Only original slot identities may recover private bytes after mutable payload hooks. */
export function materializeGoogleVideoSlots<Media extends VideoContent | AudioContent>(
  payload: unknown,
  slots: GoogleVideoSlots<Media>,
  materialize: (slot: Record<string, unknown>, media: Media) => void,
  omitInjected: (part: Record<string, unknown>) => void,
): void {
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const part = asOptionalRecord(value);
    if (!part) {
      return;
    }
    const video = slots.get(part);
    if (video) {
      Object.keys(part).forEach((key) => Reflect.deleteProperty(part, key));
      materialize(part, video);
      return;
    }
    omitInjected(part);
    Object.values(part).forEach(visit);
  };
  visit(payload);
}
