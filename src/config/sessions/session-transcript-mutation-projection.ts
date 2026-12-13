import type { SessionRowTranscriptProjection } from "../../gateway/session-row-transcript-preview.js";
import type { SessionTranscriptAuthority } from "./session-transcript-authority.types.js";
import type { TranscriptWindowUpdate } from "./session-transcript-index-postgres.js";

/** A turn persists several strict logical advances and one folded publication. */
export type TranscriptMutationAdvance = {
  steps: number;
  adjustedTime: number;
  publicationAssistant?: SessionTranscriptAuthority["lastAssistantMessage"];
};

export type TranscriptMutationOptions = {
  strictly?: boolean;
  steps?: number;
  windowUpdatedAt?: number;
  rowTranscript?: SessionRowTranscriptProjection;
  publicationAssistant?: SessionTranscriptAuthority["lastAssistantMessage"];
  persistActorMutation?: boolean;
  writeActorMutation?: (update: TranscriptWindowUpdate) => void;
  /** The projection writer supplies sibling CTE postimages, which RETURNING cannot reread. */
  writeWindowMutation?: (update: TranscriptWindowUpdate) => SessionTranscriptAuthority | undefined;
  projectionReady?: boolean;
  forwardSearchAppend?: boolean;
  unchangedPrefix?: SessionTranscriptAuthority["unchangedPrefix"];
  destructiveRewrite?: boolean;
};

export function projectTranscriptMutationPublication({
  rowTranscript,
  publicationAssistant,
  forwardSearchAppend,
  unchangedPrefix,
}: TranscriptMutationOptions): Pick<
  SessionTranscriptAuthority,
  | "forwardSearchAppend"
  | "hasMessages"
  | "lastMessagePreview"
  | "lastAssistantMessage"
  | "terminalModel"
  | "unchangedPrefix"
> {
  return {
    ...(forwardSearchAppend && { forwardSearchAppend: true as const }),
    ...(rowTranscript
      ? {
          hasMessages: rowTranscript.hasMessages,
          lastMessagePreview: rowTranscript.lastMessagePreview,
          lastAssistantMessage: rowTranscript.lastAssistantMessage,
          terminalModel: rowTranscript.terminalModel,
        }
      : {}),
    ...(unchangedPrefix && { unchangedPrefix }),
    ...(publicationAssistant !== undefined ? { lastAssistantMessage: publicationAssistant } : {}),
  };
}
