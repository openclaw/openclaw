import type { ApplicationContext } from "../../app/context.ts";
import { resolveControlUiAuthToken } from "../../app/control-ui-auth.ts";
import { markdownSessionPublicOrigin } from "../../components/markdown-session-links.ts";
import { scopedAgentParamsForSession } from "../../lib/sessions/navigation.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId, resolveChatAvatarUrl } from "./chat-state-route.ts";
import type { ChatProps } from "./chat-view.tsx";
import { resolveChatLinkFaviconFetcher } from "./link-favicon-loader.ts";
import {
  cacheChatSessionSnapshot,
  createChatDisplayFacts,
  createChatWidgetLayout,
  projectChatAvatarSources,
  readChatSessionSnapshot,
} from "./session-message-cache.ts";

export function createChatPaneResourceProps() {
  const widgetLayout = createChatWidgetLayout();
  let artifactDownload:
    | { state: ChatPageHost; resolve: NonNullable<ChatProps["resolveArtifactDownload"]> }
    | undefined;
  return (state: ChatPageHost, context: ApplicationContext) => {
    // Equivalent pane frames keep the same download owner for pending file transfers.
    if (artifactDownload?.state !== state) {
      artifactDownload = {
        state,
        resolve: async (params, signal) => {
          const { client, connectionEpoch } = state;
          if (!state.connected || !client || signal?.aborted) {
            return null;
          }
          const { resolveArtifactDownloadSource } = await import("../../api/artifact-download.ts");
          if (
            !state.connected ||
            state.client !== client ||
            state.connectionEpoch !== connectionEpoch ||
            signal?.aborted
          ) {
            return null;
          }
          return resolveArtifactDownloadSource(state, params, signal);
        },
      };
    }
    const mediaReadAllowed = state.connected && !state.isRouteSessionPending?.();
    const target = {
      sessionKey: state.sessionKey,
      ...scopedAgentParamsForSession(state, state.sessionKey),
    };
    const snapshot = readChatSessionSnapshot(state.chatMessagesBySession, state, target);
    const sessionSnapshot = snapshot?.sessionId === state.currentSessionId ? snapshot : undefined;
    return {
      autoExpandToolCalls: state.chatVerboseLevel === "full",
      toolMessageSource: chatRunPresentation(state),
      inlineCommands: state.settings.chatInlineCommands
        ? state.inlineCommandPresentation
        : undefined,
      fullMessageAgentId: target.agentId,
      widgetLayout: widgetLayout(state.chatMessagesBySession, state, target),
      talkButtonLayout: sessionSnapshot?.sessionId
        ? {
            visible: sessionSnapshot.talkButtonVisible === true,
            record(visible: boolean) {
              const current = readChatSessionSnapshot(state.chatMessagesBySession, state, target);
              if (
                current?.sessionId === sessionSnapshot.sessionId &&
                (current.talkButtonVisible === true) !== visible
              ) {
                cacheChatSessionSnapshot(state.chatMessagesBySession, state, target, {
                  ...current,
                  talkButtonVisible: visible,
                });
              }
            },
          }
        : undefined,
      displayFacts: createChatDisplayFacts(state.chatMessagesBySession, state, target),
      assistantName: state.assistantName,
      assistantAvatar: state.assistantAvatar,
      assistantAvatarUrl: resolveChatAvatarUrl(state),
      assistantAvatarSource:
        state.chatAvatarUrl ?? sessionSnapshot?.avatarSources?.[resolveChatAgentId(state) ?? ""],
      senderAgentAvatars: state.senderAgentAvatars?.size
        ? state.senderAgentAvatars
        : projectChatAvatarSources(sessionSnapshot?.avatarSources),
      mediaReadAllowed,
      mediaPolicyEpoch: state.mediaPolicyEpoch,
      connectionEpoch: state.connectionEpoch,
      embedSandboxMode: state.embedSandboxMode,
      allowExternalEmbedUrls: state.allowExternalEmbedUrls,
      fetchLinkFavicon: mediaReadAllowed ? resolveChatLinkFaviconFetcher(state) : undefined,
      assistantAttachmentAuthToken: mediaReadAllowed ? resolveControlUiAuthToken(state) : null,
      resolveArtifactDownload: artifactDownload.resolve,
      basePath: state.basePath,
      sessionPublicOrigin: markdownSessionPublicOrigin(context),
      resourceBasePath: state.resourceBasePath,
    } satisfies Partial<ChatProps>;
  };
}
