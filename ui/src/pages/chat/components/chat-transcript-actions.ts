import type { StreamGroupOptions } from "./chat-message-stream-view.tsx";
import type { ChatThreadProps, ChatThreadState } from "./chat-thread-interactions.ts";

/** Retained rows dispatch through the current pane owner, with availability tracked separately. */
export function createTranscriptActions(
  context: ChatThreadState["transcriptRenderContext"],
  props: ChatThreadProps,
) {
  // Native receipts can arrive while a replacement render is still pending.
  // Resolve its capabilities here so retained callbacks never read that props proxy.
  const current = {
    onOpenSidebar: props.onOpenSidebar,
    onOpenWorkspaceFile: props.onOpenWorkspaceFile,
    onFindWorkspaceFile: props.onFindWorkspaceFile,
    onPermissionRetry: props.onPermissionRetry,
    onOpenImage: props.onOpenImage,
    onAssistantAttachmentLoaded: props.onAssistantAttachmentLoaded,
    onOpenSessionLink: props.onOpenSessionLink,
    onOpenSubagent: props.onOpenSubagent,
    onOpenSubagents: props.onOpenSubagents,
    onRetryQueuedMessage: props.onRetryQueuedMessage,
    onSteerNow: props.onSteerNow,
    onRewindMessage: props.onRewindMessage,
    onFocusComposer: props.onFocusComposer,
    loadFullAssistantMessage: props.loadFullAssistantMessage,
    personActivity: props.personActivity ? { ...props.personActivity } : undefined,
    displayFacts: props.displayFacts,
  };
  context.actions = current;
  const displayFacts = current.displayFacts;
  // Retained parts keep these dispatchers; each call uses the current pane owner.
  const actions: NonNullable<typeof context.actions> = {
    onOpenSidebar: current.onOpenSidebar
      ? (content) => context.actions?.onOpenSidebar?.(content)
      : undefined,
    onOpenWorkspaceFile: current.onOpenWorkspaceFile
      ? (target) => context.actions?.onOpenWorkspaceFile?.(target)
      : undefined,
    onFindWorkspaceFile: current.onFindWorkspaceFile
      ? (target) => context.actions?.onFindWorkspaceFile?.(target)
      : undefined,
    onPermissionRetry: current.onPermissionRetry
      ? (message) => context.actions?.onPermissionRetry?.(message)
      : undefined,
    onAssistantAttachmentLoaded: current.onAssistantAttachmentLoaded
      ? () => context.actions?.onAssistantAttachmentLoaded?.()
      : undefined,
    onOpenSessionLink: current.onOpenSessionLink
      ? (target) => context.actions?.onOpenSessionLink?.(target)
      : undefined,
    onOpenSubagent: current.onOpenSubagent
      ? (key) => context.actions?.onOpenSubagent?.(key)
      : undefined,
    onOpenSubagents: current.onOpenSubagents
      ? (focus) => context.actions?.onOpenSubagents?.(focus)
      : undefined,
    onRetryQueuedMessage: current.onRetryQueuedMessage
      ? (id) => context.actions?.onRetryQueuedMessage?.(id)
      : undefined,
    onSteerNow: current.onSteerNow ? (runId) => context.actions?.onSteerNow?.(runId) : undefined,
    onFocusComposer: current.onFocusComposer
      ? () => context.actions?.onFocusComposer?.()
      : undefined,
    onOpenImage: current.onOpenImage
      ? (item, requestVersion) => context.actions?.onOpenImage?.(item, requestVersion)
      : undefined,
    onRewindMessage: current.onRewindMessage
      ? (entryId) => context.actions?.onRewindMessage?.(entryId) ?? false
      : undefined,
    loadFullAssistantMessage: current.loadFullAssistantMessage
      ? async (request) => context.actions?.loadFullAssistantMessage?.(request)
      : undefined,
    personActivity: current.personActivity
      ? {
          basePath: current.personActivity.basePath,
          navigate: (personId, label) => context.actions?.personActivity?.navigate(personId, label),
        }
      : undefined,
    displayFacts: displayFacts
      ? {
          forRow: (id) => {
            const original = displayFacts.forRow(id);
            return original
              ? {
                  read: () => {
                    const current = context.actions?.displayFacts?.forRow(id)?.read();
                    return current && current.scope === original.read()?.scope
                      ? current
                      : undefined;
                  },
                  write: (update) => {
                    const current = context.actions?.displayFacts?.forRow(id);
                    const scope = original.read()?.scope;
                    // An old row must not write into a different session's display cache.
                    if (scope && current?.read()?.scope === scope) {
                      current.write(update);
                    }
                  },
                }
              : undefined;
          },
        }
      : undefined,
  };
  return {
    actions,
    dependencies: [
      props.skillCommands,
      props.widgetLayout,
      Boolean(current.displayFacts),
      current.personActivity?.basePath,
      Boolean(current.personActivity),
      Boolean(current.onOpenSidebar),
      Boolean(current.onOpenWorkspaceFile),
      Boolean(current.onFindWorkspaceFile),
      Boolean(current.onPermissionRetry),
      props.resolveArtifactDownload,
      props.onRequestOpenImage,
      Boolean(current.onOpenImage),
      Boolean(current.onAssistantAttachmentLoaded),
      Boolean(current.onOpenSessionLink),
      Boolean(current.onOpenSubagent),
      Boolean(current.onOpenSubagents),
      Boolean(current.onRewindMessage),
      Boolean(current.onFocusComposer),
    ],
  };
}

export function createTranscriptMessageOptions(
  props: ChatThreadProps,
  actions: ReturnType<typeof createTranscriptActions>["actions"],
  context: ChatThreadState["transcriptRenderContext"],
  presentation: Pick<
    StreamGroupOptions,
    | "resolveLiveStream"
    | "resolveReplyPreview"
    | "presented"
    | "handoffSessionLinks"
    | "agentId"
    | "mediaPolicyKey"
    | "showAssistantAvatar"
    | "bubbleMode"
    | "interruptedRunIds"
  >,
): StreamGroupOptions {
  return {
    ...presentation,

    onReply: props.onSetReply ? (target) => context.onSetReply?.(target) : undefined,
    onOpenReply: (replyToId: string) => context.onOpenReply?.(replyToId),
    replyNavigationId: props.replyMessageAccess?.navigationId,
    onOpenSidebar: actions.onOpenSidebar,
    sessionKey: props.sessionKey,
    skillCommands: props.skillCommands,
    boardProvider: props.boardProvider,
    widgetLayout: props.widgetLayout,
    displayFacts: actions.displayFacts,
    runActive: props.runActive,
    asyncQuestions: props.asyncQuestions,
    onOpenWorkspaceFile: actions.onOpenWorkspaceFile,
    onFindWorkspaceFile: actions.onFindWorkspaceFile,
    onPermissionRetry: actions.onPermissionRetry,
    mediaOwner: props.mediaOwner,
    toolMessageSource: props.toolMessageSource,
    mediaReadAllowed: props.mediaReadAllowed,
    resourceBasePath: props.resourceBasePath,
    connectionEpoch: props.connectionEpoch,
    assistantAttachmentAuthToken: props.assistantAttachmentAuthToken ?? null,
    resolveArtifactDownload: props.resolveArtifactDownload,
    getThreadMediaMessages: (key) => context.threadMediaMessages?.get(key),
    onRequestOpenImage: props.onRequestOpenImage,
    onOpenImage: actions.onOpenImage,
    onAssistantAttachmentLoaded: actions.onAssistantAttachmentLoaded,
    canvasPluginSurfaceUrl: props.canvasPluginSurfaceUrl,
    embedSandboxMode: props.embedSandboxMode ?? "scripts",
    allowExternalEmbedUrls: props.allowExternalEmbedUrls ?? false,
    fetchLinkFavicon: props.fetchLinkFavicon,
    pluginToolIcons: props.pluginToolIcons,
  };
}
