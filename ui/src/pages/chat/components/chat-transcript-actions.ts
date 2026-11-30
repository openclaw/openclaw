import type { StreamGroupOptions } from "./chat-message-stream-view.tsx";
import type { ChatThreadProps, ChatThreadState } from "./chat-thread-interactions.ts";

/** Retained rows dispatch through the current pane owner, with availability tracked separately. */
export function createTranscriptActions(
  context: ChatThreadState["transcriptRenderContext"],
  props: ChatThreadProps,
) {
  // Native receipts can arrive while a replacement render is still pending.
  // Resolve its capabilities here so retained callbacks never read that props proxy.
  const capabilities = {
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
  context.actions = capabilities;
  const displayFacts = capabilities.displayFacts;
  // Retained parts keep these dispatchers; each call uses the current pane owner.
  const actions: NonNullable<typeof context.actions> = {
    onOpenSidebar: capabilities.onOpenSidebar
      ? (content) => context.actions?.onOpenSidebar?.(content)
      : undefined,
    onOpenWorkspaceFile: capabilities.onOpenWorkspaceFile
      ? (target) => context.actions?.onOpenWorkspaceFile?.(target)
      : undefined,
    onFindWorkspaceFile: capabilities.onFindWorkspaceFile
      ? (target) => context.actions?.onFindWorkspaceFile?.(target)
      : undefined,
    onPermissionRetry: capabilities.onPermissionRetry
      ? (message) => context.actions?.onPermissionRetry?.(message)
      : undefined,
    onAssistantAttachmentLoaded: capabilities.onAssistantAttachmentLoaded
      ? () => context.actions?.onAssistantAttachmentLoaded?.()
      : undefined,
    onOpenSessionLink: capabilities.onOpenSessionLink
      ? (target) => context.actions?.onOpenSessionLink?.(target)
      : undefined,
    onOpenSubagent: capabilities.onOpenSubagent
      ? (key) => context.actions?.onOpenSubagent?.(key)
      : undefined,
    onOpenSubagents: capabilities.onOpenSubagents
      ? (focus) => context.actions?.onOpenSubagents?.(focus)
      : undefined,
    onRetryQueuedMessage: capabilities.onRetryQueuedMessage
      ? (id) => context.actions?.onRetryQueuedMessage?.(id)
      : undefined,
    onSteerNow: capabilities.onSteerNow
      ? (runId) => context.actions?.onSteerNow?.(runId)
      : undefined,
    onFocusComposer: capabilities.onFocusComposer
      ? () => context.actions?.onFocusComposer?.()
      : undefined,
    onOpenImage: capabilities.onOpenImage
      ? (item, requestVersion) => context.actions?.onOpenImage?.(item, requestVersion)
      : undefined,
    onRewindMessage: capabilities.onRewindMessage
      ? (entryId) => context.actions?.onRewindMessage?.(entryId) ?? false
      : undefined,
    loadFullAssistantMessage: capabilities.loadFullAssistantMessage
      ? async (request) => context.actions?.loadFullAssistantMessage?.(request)
      : undefined,
    personActivity: capabilities.personActivity
      ? {
          basePath: capabilities.personActivity.basePath,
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
      Boolean(capabilities.displayFacts),
      capabilities.personActivity?.basePath,
      Boolean(capabilities.personActivity),
      Boolean(capabilities.onOpenSidebar),
      Boolean(capabilities.onOpenWorkspaceFile),
      Boolean(capabilities.onFindWorkspaceFile),
      Boolean(capabilities.onPermissionRetry),
      props.resolveArtifactDownload,
      props.onRequestOpenImage,
      Boolean(capabilities.onOpenImage),
      Boolean(capabilities.onAssistantAttachmentLoaded),
      Boolean(capabilities.onOpenSessionLink),
      Boolean(capabilities.onOpenSubagent),
      Boolean(capabilities.onOpenSubagents),
      Boolean(capabilities.onRewindMessage),
      Boolean(capabilities.onFocusComposer),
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
