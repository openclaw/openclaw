import { getOpenClawSystemUpdateKind } from "../internal-runtime-context.js";
import type { AgentMessage } from "../runtime/index.js";

export function retirePromptUpdates(messages: AgentMessage[], restart: boolean): AgentMessage[] {
  if (!restart) {
    return messages;
  }
  const retained = messages.filter(
    (message) => getOpenClawSystemUpdateKind(message) !== "prompt-update",
  );
  return retained.length === messages.length ? messages : retained;
}
