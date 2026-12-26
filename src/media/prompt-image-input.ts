import { readPersistedMediaImageLayout } from "../agents/embedded-agent-runner/run/prompt-image-metadata.js";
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
