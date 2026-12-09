import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasRuntimeContextMarker } from "../../llm/types.js";
import { isOriginalVisibleUserInput } from "../../sessions/session-self-snooze.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { captureGatewayForkRequester } from "./gateway-caller-context.js";

export function captureUserMessageExcerptMatcher(messages: readonly AgentMessage[]) {
  const passages = messages.flatMap((message) => {
    if (
      message.role !== "user" ||
      message.synthetic ||
      hasRuntimeContextMarker(message) ||
      !isOriginalVisibleUserInput(message)
    ) {
      return [];
    }
    const user: PersistedUserTurnMessage = message;
    const metadata = user["__openclaw"];
    if (
      metadata?.widgetPrompt ||
      (metadata?.mirrorOrigin &&
        user.provenance?.kind !== "external_user" &&
        typeof metadata.upstreamUserText !== "string")
    ) {
      return [];
    }
    return typeof message.content === "string"
      ? [message.content]
      : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  });
  return (excerpt: string) =>
    excerpt.trim().length > 0 && passages.some((text) => text.includes(excerpt));
}

export async function callingUserMessageHasExcerpt(
  agentId: string,
  sessionKey: string | undefined,
  sessionId: string | undefined,
  config: OpenClawConfig | undefined,
  excerpt: string,
): Promise<boolean> {
  if (!sessionKey || !sessionId) {
    return false;
  }
  const entryId = captureGatewayForkRequester(sessionKey, agentId)?.userEntryId;
  if (!entryId) {
    return false;
  }
  const { bindSessionTranscriptStoreScope } =
    await import("../../config/sessions/session-accessor.transcript-target.js");
  const { withSessionTranscriptDeltaReader } =
    await import("../../config/sessions/session-transcript-delta-read.js");
  const scope = bindSessionTranscriptStoreScope({ agentId, sessionKey, sessionId }, config);
  const [source] = await withSessionTranscriptDeltaReader(scope, (reader) =>
    reader.replayGroups({ entryIds: [entryId] }),
  );
  return source !== undefined && captureUserMessageExcerptMatcher([source.message])(excerpt);
}
