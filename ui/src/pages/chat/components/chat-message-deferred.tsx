import { lazy, Show } from "solid-js";
import { parseYouTubeVideoUrl } from "../../../lib/chat/youtube-video.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import {
  AssistantAttachments as AssistantAttachmentsView,
  MessageAttachment as MessageAttachmentView,
} from "./chat-message-attachments-solid.tsx";
import { MessageImages as MessageImagesView } from "./chat-message-images-solid.tsx";
import type { ToolCardContentProps } from "./chat-tool-card-types.ts";
import { widgetPreviewHeight } from "./widget-preview-layout.ts";
const Preview = lazy(() => import("./widget-card-view.tsx"), { export: "AssistantViewPreview" });
const Recommendation = lazy(() => import("./chat-clawhub-card.tsx"), {
  export: "ChatClawHubCard",
});
const PermissionCard = lazy(() => import("./chat-permission-card.tsx"), {
  export: "ChatPermissionCard",
});

export function ChatPermissionCard(
  props: Parameters<typeof import("./chat-permission-card.tsx").ChatPermissionCard>[0],
) {
  return (
    <ChatLazyBoundary>
      <PermissionCard {...props} />
    </ChatLazyBoundary>
  );
}

const CreatedAutomations = lazy(() => import("./chat-created-automations.tsx"), {
  export: "ChatCreatedAutomations",
});

export function AutomationCreationCard(
  props: Parameters<typeof import("./chat-created-automations.tsx").ChatCreatedAutomations>[0],
) {
  return (
    <ChatLazyBoundary>
      <CreatedAutomations {...props} />
    </ChatLazyBoundary>
  );
}

const TemplatePluginReceipt = lazy(() => import("./chat-template-plugin-card.tsx"), {
  export: "ChatTemplatePluginCards",
});

export function MessageImages(props: Parameters<typeof MessageImagesView>[0]) {
  return (
    <Show when={props.images.length + (props.previews?.length ?? 0) > 0}>
      <MessageImagesView {...props} />
    </Show>
  );
}

export function AssistantAttachments(props: Parameters<typeof AssistantAttachmentsView>[0]) {
  return (
    <Show when={props.attachments.length > 0}>
      <AssistantAttachmentsView {...props} />
    </Show>
  );
}

export function MessageAttachment(props: Parameters<typeof MessageAttachmentView>[0]) {
  return <MessageAttachmentView {...props} />;
}

export function ToolPreview(
  props: Parameters<typeof import("./widget-card-view.tsx").ToolPreview>[0],
) {
  return (
    <ChatLazyBoundary
      fallback={
        <>
          <Show
            when={
              props.preview?.kind === "canvas" &&
              props.preview.surface === "assistant_message" &&
              (props.options?.mediaReadAllowed === false ||
                props.preview.mcpApp ||
                !parseYouTubeVideoUrl(props.preview.url))
                ? props.preview
                : undefined
            }
          >
            {(preview) => (
              <div
                class="chat-tool-card__preview"
                aria-hidden="true"
                style={{
                  "min-height": `${widgetPreviewHeight(preview(), props.options?.widgetLayout)}px`,
                }}
              />
            )}
          </Show>
          <Show when={props.options?.rawText}>
            <div class="chat-tool-card__widget-raw" aria-hidden="true">
              <div class="chat-tool-card__raw" />
            </div>
          </Show>
        </>
      }
    >
      <Preview {...props} />
    </ChatLazyBoundary>
  );
}

export function ChatClawHubCard(
  props: Parameters<typeof import("./chat-clawhub-card.tsx").ChatClawHubCard>[0],
) {
  return (
    <ChatLazyBoundary>
      <Recommendation {...props} />
    </ChatLazyBoundary>
  );
}

export function ChatTemplatePluginCards(
  props: Parameters<typeof import("./chat-template-plugin-card.tsx").ChatTemplatePluginCards>[0],
) {
  return (
    <Show when={props.notices.length > 0}>
      <ChatLazyBoundary>
        <TemplatePluginReceipt {...props} />
      </ChatLazyBoundary>
    </Show>
  );
}

const ExpandedContent = lazy(() => import("./chat-tool-expanded.solid.tsx"), {
  export: "ExpandedToolCardContent",
});

export function ExpandedToolCardContent(props: ToolCardContentProps) {
  return (
    <ChatLazyBoundary>
      <ExpandedContent {...props} />
    </ChatLazyBoundary>
  );
}
