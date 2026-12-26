import { appendCurrentInboundContext } from "../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import type { SteeringInboundContext } from "../agents/internal-runtime-context.js";

const JOINED_NOTE = {
  kind: "runtime-instruction" as const,
  text: "This message is from the person in this chat, who joined the task another session sent you. Your final reply now also goes to them automatically, so answer them there and do not send it separately. A session waiting for this task gets that same reply and nothing after it, so finish the task in this turn: if a command moved to the background, wait for its result instead of ending the turn. Include the full result and what the person changed.",
};

export function addPeerRunJoinedNote(
  context: SteeringInboundContext | undefined,
): SteeringInboundContext {
  const consume = context?.consumeForSubmission;
  return {
    ...appendCurrentInboundContext(context, [JOINED_NOTE]),
    ...(consume
      ? { consumeForSubmission: () => appendCurrentInboundContext(consume(), [JOINED_NOTE]) }
      : {}),
  };
}
