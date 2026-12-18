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
  userTurnTranscriptRecorder?: Pick<UserTurnTranscriptRecorder, "message">;
};

export function hasPromptImageInput(input?: PromptInput): boolean {
  return promptAnswerMediaKind(input) === "image";
}

export function promptAnswerMediaKind(input?: PromptInput): "image" | "audio" | undefined {
  const message = input?.userTurnTranscriptRecorder?.message;
  const suppressed = message
    ? readPersistedMediaImageLayout(message)?.suppressedFactIndexes
    : undefined;
  const recorded = message ? readPersistedMediaFacts(message) : undefined;
  const needsImageBytes = (fact: MediaFact) =>
    isImageMediaFact(fact) && fact.hydrationSuppressed !== true;
  if (
    input?.images?.length ||
    input?.imageOrder?.length ||
    input?.media?.some(needsImageBytes) ||
    (recorded &&
      applyRunHydrationSuppression(recorded, input?.media).some(
        (fact, index) => needsImageBytes(fact) && !suppressed?.includes(index),
      ))
  ) {
    return "image";
  }
  if (
    input?.media?.some((fact) => fact.nativeAudio) ||
    recorded?.some((fact) => fact.nativeAudio)
  ) {
    return "audio";
  }
  return undefined;
}
