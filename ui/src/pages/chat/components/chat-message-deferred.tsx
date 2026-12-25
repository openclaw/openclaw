import { lazy, Show, type Component } from "solid-js";
import { readToolApprovalReviews } from "../../../lib/chat/tool-approval-reviews.ts";
import { isRoutineWidgetReceipt } from "../../../lib/chat/tool-cards.ts";
import { parseYouTubeVideoUrl } from "../../../lib/chat/youtube-video.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { LoadingToolRow } from "./chat-tool-card-chrome.tsx";
import { ToolCardRowPlaceholder } from "./chat-tool-card-placeholder.tsx";
import type { ToolCardContentProps, ToolCardProps } from "./chat-tool-card-types.ts";
import { widgetPreviewHeight } from "./widget-preview-layout.ts";

// Isolate row loading so a slow import cannot hide the live activity headline or its siblings.
function activityRow<P extends object>(Row: Component<P>) {
  return (props: P) => (
    <ChatLazyBoundary
      fallback={
        <LoadingToolRow icon={null} running={false}>
          {t("common.loading")}
        </LoadingToolRow>
      }
    >
      <Row {...props} />
    </ChatLazyBoundary>
  );
}

const loadActivity = () => import("./chat-message-activity-operation.tsx");
export const ActivityOperation = activityRow(lazy(loadActivity, { export: "ActivityOperation" }));
export const PreparedActivityRow = activityRow(
  lazy(loadActivity, { export: "PreparedActivityRow" }),
);
export const LifecycleOperations = activityRow(
  lazy(loadActivity, { export: "LifecycleOperations" }),
);

const loadToolCards = () => import("./chat-tool-cards.solid.tsx");
const Card = lazy(loadToolCards, { export: "ChatToolCard" });
export function ChatToolCard(props: ToolCardProps) {
  return (
    <ChatLazyBoundary
      fallback={
        <Show when={!isRoutineWidgetReceipt(props.card)}>
          <ToolCardRowPlaceholder {...props} />
        </Show>
      }
    >
      <Card {...props} />
    </ChatLazyBoundary>
  );
}

const ApprovalReviews = lazy(loadToolCards, { export: "ToolApprovalReviews" });
export function ToolApprovalReviews(props: Parameters<typeof ApprovalReviews>[0]) {
  return (
    <Show when={readToolApprovalReviews(props.card.details).length > 0}>
      <ChatLazyBoundary>
        <ApprovalReviews {...props} />
      </ChatLazyBoundary>
    </Show>
  );
}

const Images = lazy(() => import("./chat-message-images-solid.tsx"), {
  export: "MessageImages",
});
const Attachments = lazy(() => import("./chat-message-attachments-solid.tsx"), {
  export: "AssistantAttachments",
});
const Attachment = lazy(() => import("./chat-message-attachments-solid.tsx"), {
  export: "MessageAttachment",
});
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

export function MessageImages(
  props: Parameters<typeof import("./chat-message-images-solid.tsx").MessageImages>[0],
) {
  return (
    <Show when={props.images.length + (props.previews?.length ?? 0) > 0}>
      <ChatLazyBoundary>
        <Images {...props} />
      </ChatLazyBoundary>
    </Show>
  );
}

export function AssistantAttachments(
  props: Parameters<typeof import("./chat-message-attachments-solid.tsx").AssistantAttachments>[0],
) {
  return (
    <Show when={props.attachments.length > 0}>
      <ChatLazyBoundary>
        <Attachments {...props} />
      </ChatLazyBoundary>
    </Show>
  );
}

export function MessageAttachment(
  props: Parameters<typeof import("./chat-message-attachments-solid.tsx").MessageAttachment>[0],
) {
  return (
    <ChatLazyBoundary>
      <Attachment {...props} />
    </ChatLazyBoundary>
  );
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
