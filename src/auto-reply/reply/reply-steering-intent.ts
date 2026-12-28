import { turnAudioNeedsOwnExecution } from "../../media-understanding/turn-audio.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import type { InlineDirectives } from "./directive-handling.parse.js";

export type ReplySteeringIntent =
  | Readonly<{ kind: "continue-existing" }>
  | Readonly<{ kind: "new-execution" }>;

export function resolveReplySteeringIntent(params: {
  directives: InlineDirectives;
  resetTriggered: boolean;
  recorder?: UserTurnTranscriptRecorder;
}): ReplySteeringIntent {
  const { directives } = params;
  return params.resetTriggered ||
    directives.hasModelDirective ||
    directives.hasExecDirective ||
    directives.hasElevatedDirective ||
    directives.hasThinkDirective ||
    directives.hasFastDirective ||
    directives.hasReasoningDirective ||
    (params.recorder !== undefined && turnAudioNeedsOwnExecution(params.recorder))
    ? { kind: "new-execution" }
    : { kind: "continue-existing" };
}
