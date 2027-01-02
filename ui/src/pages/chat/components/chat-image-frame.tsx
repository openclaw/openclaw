import type { JSX } from "@solidjs/web";
import { Show, createMemo, lazy } from "solid-js";
import { ignoreOptionalImportFailure } from "../../../app/stale-chunk-reload.ts";
import { isInlineImageSource } from "../../../lib/chat/message-extract.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { imageTitle } from "./chat-image-presentation.ts";
import {
  fitChatImagePreview,
  MIN_CHAT_IMAGE_PREVIEW_WIDTH,
  resolveChatImagePreviewSize,
  type ChatImagePreviewSize,
} from "./chat-image-preview-size.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import {
  AssistantAttachmentStatusCard,
  type AssistantAttachmentStatusCardProps,
} from "./chat-message-attachment-status-solid.tsx";
import { openMessageImage, readImageOriginalBlob } from "./chat-message-image-open.ts";
import { isLocalAssistantAttachmentSource } from "./chat-message-local-media.ts";
import type { ImageBlock, ImageRenderOptions } from "./chat-message-media.ts";

const ChatImageActions = lazy(
  () =>
    import("./chat-image-actions.tsx").catch((error: unknown) => {
      ignoreOptionalImportFailure(error);
      throw error;
    }),
  { export: "ChatImageActions" },
);

export type ImagePresentation = {
  image: ImageBlock;
  key?: symbol;
  managed: boolean;
  originalUnavailable?: boolean;
  previewUnavailable?: boolean;
  previewUrl?: string;
  previewBlob?: Blob;
  previewSize?: ReturnType<typeof resolveChatImagePreviewSize>;
  awaitingSize?: boolean;
  state?: "loading" | "unavailable";
  actions?: Pick<AssistantAttachmentStatusCardProps, "path" | "onAllow" | "onRetry" | "onOpen">;
  reason?: string;
};

export function updateImagePreview(
  element: HTMLImageElement,
  url: string,
  title: string,
  dimensions: Pick<ImageBlock, "width" | "height">,
  retaining: boolean,
) {
  const attribute = (name: string, value: string | number | undefined) => {
    if (value === undefined) {
      element.removeAttribute(name);
    } else if (element.getAttribute(name) !== String(value)) {
      element.setAttribute(name, String(value));
    }
  };
  attribute("alt", title);
  attribute("loading", isInlineImageSource(url) || retaining ? "eager" : "lazy");
  attribute(
    "srcset",
    url.includes("&variant=thumbnail&width=")
      ? `${url.replace(/&width=\d+/u, "&width=480")} 1x, ${url.replace(/&width=\d+/u, "&width=960")} 2x`
      : undefined,
  );
  attribute("width", dimensions.width);
  attribute("height", dimensions.height);
  attribute("src", url);
}

export function ImageFrame(props: {
  model: ImagePresentation;
  presentation: {
    observeFrame: (element: Element | undefined) => void;
    admit: () => void;
    renderPreviewElement: (image: ImageBlock, url: string, title: string) => HTMLImageElement;
  };
  options: ImageRenderOptions;
  previewBounds?: ChatImagePreviewSize;
}): JSX.Element {
  const image = () => props.model.image;
  const title = () => imageTitle(image());
  const compact = () => props.model.state === "unavailable";
  const pending = () => props.model.state === "loading";
  const loadOriginal = () => readImageOriginalBlob(image(), props.options);
  const hasFileActions = () =>
    !props.model.originalUnavailable &&
    (props.model.managed || (compact() && isLocalAssistantAttachmentSource(image().url ?? "")));
  const dimensions = createMemo(() => {
    const size = props.model.previewSize ?? resolveChatImagePreviewSize(image());
    return !compact() && props.previewBounds
      ? fitChatImagePreview(size, props.previewBounds)
      : size;
  });
  const smallPreview = () => !compact() && (dimensions().width < 80 || dimensions().height < 32);
  return (
    <span
      ref={props.presentation.observeFrame}
      class={[
        "chat-image-frame chat-image-frame--image",
        {
          "chat-image-frame--managed": props.model.managed,
          "chat-image-frame--small": smallPreview(),
          "chat-image-frame--small-actions": smallPreview() && hasFileActions(),
          "chat-image-frame--compact": compact(),
          "chat-image-frame--compact-actions": compact() && hasFileActions(),
        },
      ]}
      style={{
        "margin-bottom": image().downscaled && !compact() ? "20px" : undefined,
        ...(props.model.awaitingSize
          ? undefined
          : {
              "--chat-image-width": `${compact() ? Math.max(MIN_CHAT_IMAGE_PREVIEW_WIDTH, dimensions().width) : dimensions().width}px`,
              "--chat-image-ratio": compact()
                ? "auto"
                : `${dimensions().width} / ${dimensions().height}`,
            }),
      }}
      aria-busy={pending() ? "true" : "false"}
      role={pending() ? "status" : undefined}
      aria-label={pending() ? t("common.loading") : undefined}
    >
      <Show
        when={!compact()}
        fallback={
          <AssistantAttachmentStatusCard
            label={image().fileName ?? image().alt ?? t("chat.imageLightbox.untitled")}
            retryTarget={image().fileName?.trim() || image().alt?.trim()}
            badge={
              props.model.previewUnavailable
                ? image().downscaled
                  ? t("chat.imageLightbox.downscaledBadge")
                  : ""
                : t("chat.attachments.unavailable")
            }
            reason={
              props.model.previewUnavailable
                ? t("chat.attachments.previewUnavailable")
                : props.model.reason
            }
            {...props.model.actions}
          />
        }
      >
        <span class="chat-image-surface">
          <button
            type="button"
            class="chat-message-image-button"
            aria-label={t("chat.imageLightbox.open", { title: title() })}
            aria-disabled={
              props.options.mediaReadAllowed !== false && props.model.previewUrl
                ? undefined
                : "true"
            }
            onFocus={() => props.presentation.admit()}
            onClick={(event) => {
              event.stopPropagation();
              if (props.options.mediaReadAllowed === false) {
                return;
              }
              if (props.model.previewUrl) {
                openMessageImage(
                  image(),
                  props.model.previewUrl,
                  props.options,
                  undefined,
                  undefined,
                  props.model.previewBlob,
                );
              } else {
                props.presentation.admit();
              }
            }}
          >
            <Show
              when={props.model.previewUrl}
              fallback={<span class="chat-image-skeleton skeleton" aria-hidden="true" />}
            >
              {(url) => <>{props.presentation.renderPreviewElement(image(), url(), title())}</>}
            </Show>
          </button>
        </span>
        <Show when={image().downscaled}>
          <span
            class="label"
            style={{ position: "absolute", top: "100%", "white-space": "nowrap" }}
          >
            {t("chat.imageLightbox.downscaledBadge")}
          </span>
        </Show>
      </Show>
      <Show when={!pending() && hasFileActions()}>
        <ChatLazyBoundary hideError>
          <ChatImageActions
            disabled={props.options.mediaReadAllowed === false}
            title={title()}
            readOriginalBlob={loadOriginal}
            overlay={!compact() && !smallPreview()}
          />
        </ChatLazyBoundary>
      </Show>
    </span>
  );
}
