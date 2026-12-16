import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";

export const WEBCHAT_PROMPT_REACTIONS_CAPABILITY = "webchat-prompt-reactions";

export function mergeRecordedClientCapabilities(
  recorded: readonly string[] | undefined,
  declared: readonly string[],
): string[] {
  return [
    ...new Set([
      ...(recorded ?? []).filter((cap) => cap !== GATEWAY_CLIENT_CAPS.NO_QUESTION_INPUT),
      ...declared,
    ]),
  ].toSorted();
}
