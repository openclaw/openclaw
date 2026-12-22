import type { InlineDirectives } from "./directive-handling.parse.js";

export type ReplySteeringIntent =
  | Readonly<{ kind: "continue-existing" }>
  | Readonly<{ kind: "new-execution" }>;

export function resolveReplySteeringIntent(params: {
  directives: InlineDirectives;
  resetTriggered: boolean;
}): ReplySteeringIntent {
  const { directives } = params;
  return params.resetTriggered ||
    directives.hasModelDirective ||
    directives.hasExecDirective ||
    directives.hasElevatedDirective ||
    directives.hasThinkDirective ||
    directives.hasFastDirective ||
    directives.hasReasoningDirective
    ? { kind: "new-execution" }
    : { kind: "continue-existing" };
}
