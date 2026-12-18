import { isControlUiClient } from "../../../packages/gateway-protocol/src/client-info.js";
import { validateChatDictationSupportParams } from "../../../packages/gateway-protocol/src/index.js";
import type { DictationAudioSupport } from "../../agents/dictation-audio.js";
import { resolveConfiguredThinkingDefaultCore } from "../../agents/model-thinking-default-core.js";
import { normalizeThinkLevel } from "../../auto-reply/thinking.shared.js";
import { resolveSessionWorkStartError } from "../../config/sessions/session-work-start.js";
import { resolveProjectedAgentRunProgressState } from "../../infra/agent-run-registry.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { resolveGatewaySessionTurnModelRef } from "../session-utils-store-lineage.js";
import { withGatewaySessionEntry } from "../session-utils-store.js";
import { areGatewayUploadsEnabled } from "../upload-policy.js";
import { readSessionWorkerPlacementAsync } from "../worker-environments/session-placement-lifecycle.js";
import { isChatSessionResetFresh, isLocalDirectChat } from "./chat-send-local-input.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import { hasCompetingChatWork } from "./chat-send-work-admission.js";
import { isSyntheticGatewayCaller } from "./gateway-personal-caller.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { assertValidParams } from "./validation.js";

type Selection = Pick<
  PreparedChatSendSession,
  | "cfg"
  | "agentId"
  | "sessionKey"
  | "entry"
  | "storePath"
  | "resolvedSessionModel"
  | "requestedSessionId"
>;

export async function supportsChatDictation(
  { client, context, sessionMutationAuthorization }: GatewayRequestHandlerOptions,
  {
    cfg,
    agentId,
    sessionKey,
    entry,
    storePath,
    resolvedSessionModel,
    requestedSessionId,
  }: Selection,
  thinking?: string,
): Promise<DictationAudioSupport> {
  if (
    !client?.internal?.authenticatedControlUi ||
    !isControlUiClient(client.connect.client) ||
    isSyntheticGatewayCaller(client) ||
    sessionMutationAuthorization?.participationCeiling ||
    !areGatewayUploadsEnabled((context.getCommittedRuntimeConfig ?? context.getRuntimeConfig)()) ||
    !resolvedSessionModel ||
    !entry?.sessionId ||
    isIncognitoSessionKey(sessionKey) ||
    resolveSessionWorkStartError(sessionKey, entry) ||
    hasCompetingChatWork({
      storePath,
      agentId,
      sessionKey,
      backingSessionId: entry.sessionId,
      activeRunScopeKey: sessionKey,
    }) ||
    resolveProjectedAgentRunProgressState({
      agentId,
      sessionId: entry.sessionId,
      sessionKeys: [sessionKey],
    }) !== undefined
  ) {
    return false;
  }
  try {
    const placement = await readSessionWorkerPlacementAsync({
      context,
      sessionId: entry.sessionId,
    });
    if (
      !isLocalDirectChat({
        cfg,
        client,
        entry,
        placement,
        sessionKey,
        requestedSessionId,
        acpMeta: entry.acp ?? null,
      })
    ) {
      return false;
    }
    const { supportsDictationAudio } = await import("../../agents/dictation-audio.js");
    return await supportsDictationAudio({
      cfg,
      agentId,
      sessionKey,
      ...resolvedSessionModel,
      sessionEntry: entry,
      thinking:
        normalizeThinkLevel(thinking) ??
        normalizeThinkLevel(entry.thinkingLevel) ??
        resolveConfiguredThinkingDefaultCore({ cfg, agentId, ...resolvedSessionModel }),
    });
  } catch {
    return false;
  }
}

export async function handleChatDictationSupport(options: GatewayRequestHandlerOptions) {
  const { params, respond, context } = options;
  if (
    !assertValidParams(params, validateChatDictationSupportParams, "chat.dictationSupport", respond)
  ) {
    return;
  }
  let support: DictationAudioSupport = false;
  try {
    const cfg = context.getRuntimeConfig();
    const access = options.sessionAccessAuthority;
    if (access) {
      const { agentId, sessionKey, sessionId } = access.target;
      const current = await withGatewaySessionEntry(
        sessionKey,
        { agentId, includeLifecycle: true },
        (read) => read,
        cfg,
      );
      access.assertCurrent();
      const { entry, storePath } = current;
      if (entry && isChatSessionResetFresh({ session: current, context }, current, entry)) {
        const resolvedSessionModel = await resolveGatewaySessionTurnModelRef({
          cfg,
          agentId,
          sessionKey,
          entry,
        });
        support = await supportsChatDictation(
          options,
          {
            cfg,
            agentId,
            sessionKey,
            entry,
            storePath,
            resolvedSessionModel,
            requestedSessionId: sessionId,
          },
          params.thinking,
        );
      }
      access.assertCurrent();
    }
  } catch {
    support = false;
  }
  respond(true, support ? { supported: true, ...support } : { supported: false });
}
