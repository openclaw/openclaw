import { lazy, Show, type Element } from "solid-js";
import { parseYouTubeVideoUrl } from "../../../lib/chat/youtube-video.ts";
import type { BackgroundRequestControls } from "../chat-background-request-controls.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import type { ToolCardContentProps } from "./chat-tool-card-types.ts";
import { widgetPreviewHeight } from "./widget-preview-layout.ts";

const Move = lazy(() => import("../chat-background-requests.tsx"), { export: "MoveRequest" });

export function MoveRequest(props: {
  controls?: BackgroundRequestControls;
  runId?: string | null;
  summary?: () => Element;
}) {
  return (
    <Show
      fallback={props.summary?.()}
      when={props.runId && props.controls?.moveRunId === props.runId ? props.controls : undefined}
    >
      {(controls) => (
        <ChatLazyBoundary fallback={props.summary?.()} errorContent={props.summary?.()}>
          <Move controls={controls()} summary={props.summary} />
        </ChatLazyBoundary>
      )}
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
