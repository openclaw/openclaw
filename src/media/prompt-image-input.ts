import { asSafeIntegerInRange } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readUnsentTurnRecordings } from "../sessions/reply-operation-steered-input.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import {
  applyRunHydrationSuppression,
  isImageMediaFact,
  isRecordedAudioFact,
  readPersistedMediaFacts,
  type MediaFact,
} from "./media-facts.js";
import type { PromptImageOrderEntry } from "./prompt-image-order.js";

export type MediaImageLayout = {
  slots: Array<{ kind: "inline" | "offloaded"; factIndex?: number }>;
  suppressedFactIndexes?: number[];
};

export function readPersistedMediaImageLayout(message: object): MediaImageLayout | undefined {
  const record = asOptionalRecord(
    asOptionalRecord(Reflect.get(message, "__openclaw"))?.mediaImageLayout,
  );
  if (!record) {
    return undefined;
  }
  const slots = Array.isArray(record.slots)
    ? record.slots.flatMap((entry) => {
        const slot = asOptionalRecord(entry);
        if (slot?.kind !== "inline" && slot?.kind !== "offloaded") {
          return [];
        }
        const kind: MediaImageLayout["slots"][number]["kind"] = slot.kind;
        const factIndex = asSafeIntegerInRange(slot.factIndex, { min: 0 });
        return [
          {
            kind,
            ...(factIndex !== undefined ? { factIndex } : {}),
          },
        ];
      })
    : [];
  const suppressedFactIndexes = Array.isArray(record.suppressedFactIndexes)
    ? record.suppressedFactIndexes.filter(
        (entry): entry is number => asSafeIntegerInRange(entry, { min: 0 }) !== undefined,
      )
    : [];
  return slots.length > 0 || suppressedFactIndexes.length > 0
    ? { slots, suppressedFactIndexes }
    : undefined;
}

type PromptInput = {
  images?: readonly unknown[];
  imageOrder?: readonly PromptImageOrderEntry[];
  media?: readonly MediaFact[];
  inputAttachmentMedia?: readonly MediaFact[];
  userTurnTranscriptRecorder?: Pick<UserTurnTranscriptRecorder, "message">;
  replyOperation?: ReplyOperation;
};

function recordedMedia(input?: PromptInput) {
  const message = input?.userTurnTranscriptRecorder?.message;
  return message ? readPersistedMediaFacts(message) : undefined;
}

export function promptAudioInput(input?: PromptInput, recorded = recordedMedia(input)) {
  const sources = [input?.media, input?.inputAttachmentMedia, recorded];
  if (
    sources.some((media) => media?.some(isRecordedAudioFact)) ||
    (input?.replyOperation && readUnsentTurnRecordings(input.replyOperation).length > 0)
  ) {
    return "recording";
  }
  const uploads = sources.find((media) => media?.some((fact) => fact.nativeAudio));
  return uploads?.filter((fact) => fact.nativeAudio && fact.audioUpload);
}

export function promptInputMedia(input?: PromptInput) {
  const message = input?.userTurnTranscriptRecorder?.message;
  const recorded = recordedMedia(input);
  const audio = Boolean(promptAudioInput(input, recorded));
  const needsImageBytes = (fact: MediaFact) =>
    isImageMediaFact(fact) && fact.hydrationSuppressed !== true;
  const suppressed = message
    ? readPersistedMediaImageLayout(message)?.suppressedFactIndexes
    : undefined;
  const image = Boolean(
    input?.images?.length ||
    input?.imageOrder?.length ||
    input?.media?.some(needsImageBytes) ||
    (recorded &&
      applyRunHydrationSuppression(recorded, input?.media).some(
        (fact, index) => needsImageBytes(fact) && !suppressed?.includes(index),
      )),
  );
  return { image, audio };
}

export function hasPromptImageInput(input?: PromptInput): boolean {
  return promptInputMedia(input).image;
}

export function promptAnswerMediaKind(input?: PromptInput): "image" | "audio" | undefined {
  const media = promptInputMedia(input);
  return media.image ? "image" : media.audio ? "audio" : undefined;
}
