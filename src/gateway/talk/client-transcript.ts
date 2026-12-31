import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { appendClientVoiceTranscript } from "../../talk/client-voice-session.js";
import { isDashboardSessionTitleCandidate } from "../dashboard-session-title.js";
import { scheduleChatDashboardSessionTitle } from "../server-methods/chat-send-background.js";
import type { GatewayRequestContext } from "../server-methods/types.js";

export async function appendTalkClientTranscript(
  params: Parameters<typeof appendClientVoiceTranscript>[0] & {
    config: OpenClawConfig;
    sessionTarget: { sessionKey: string; storePath: string };
  },
  context: GatewayRequestContext,
  writer?: Parameters<typeof appendClientVoiceTranscript>[1],
  append: typeof appendClientVoiceTranscript = appendClientVoiceTranscript,
): Promise<void> {
  const scope = { ...params.sessionTarget, agentId: params.agentId };
  if (
    params.role !== "user" ||
    !isDashboardSessionTitleCandidate({ sessionKey: scope.sessionKey, userMessage: params.text })
  ) {
    return append(params, writer);
  }
  let admittedSessionId: string | undefined;
  await append(
    {
      ...params,
      onCommitted(sessionId) {
        admittedSessionId = sessionId;
      },
    },
    writer,
  );
  if (admittedSessionId) {
    scheduleChatDashboardSessionTitle({
      ...scope,
      admittedSessionId,
      cfg: params.config,
      context,
      request: { rawMessage: params.text, normalizedAttachments: [] },
    });
  }
}
