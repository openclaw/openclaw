import { readPersistedMediaImageLayout } from "../agents/embedded-agent-runner/run/prompt-image-metadata.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import {
  applyRunHydrationSuppression,
  isImageMediaFact,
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
};

export function promptInputMedia(input?: PromptInput) {
  const message = input?.userTurnTranscriptRecorder?.message;
  const recorded = message ? readPersistedMediaFacts(message) : undefined;
  const audio = Boolean(
    input?.media?.some((fact) => fact.nativeAudio) ||
    input?.inputAttachmentMedia?.some((fact) => fact.nativeAudio) ||
    recorded?.some((fact) => fact.nativeAudio),
  );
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
