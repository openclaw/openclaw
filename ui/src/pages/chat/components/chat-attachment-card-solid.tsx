import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { t } from "../../../lib/reactive/i18n.ts";
import { AttachmentCardHeader } from "./chat-attachment-card-header.tsx";
import type { AttachmentCardHeaderOptions } from "./chat-attachment-card.ts";
import { attachmentContextCopyRef } from "./chat-attachment-context-copy.ts";

export { AttachmentCardHeader, CompactAttachmentCard } from "./chat-attachment-card-header.tsx";

export function AttachmentPreviewSkeleton() {
  return (
    <div class="sidebar-attachment-preview__loading" role="status" aria-label={t("common.loading")}>
      <div class="skeleton skeleton-line" aria-hidden="true" />
      <div class="skeleton skeleton-line skeleton-line--long" aria-hidden="true" />
      <div class="skeleton skeleton-line skeleton-line--medium" aria-hidden="true" />
    </div>
  );
}

export function AttachmentStateCard(
  props: AttachmentCardHeaderOptions & {
    imagePreview: boolean;
    children?: JSX.Element;
    previewRatio?: string;
    error?: string;
    onRetry?: () => void;
  },
) {
  const copyRef = attachmentContextCopyRef(() => ({
    name: props.label,
    href: props.onDownload || props.downloadPending ? undefined : props.downloadHref,
  }));
  return (
    <div
      ref={copyRef}
      class={[
        "chat-assistant-attachment-card",
        `chat-assistant-attachment-card--${props.kind}`,
        "sidebar-attachment-preview__state-card",
      ]}
      aria-busy={props.downloadPending ? "true" : undefined}
    >
      <AttachmentCardHeader {...props} visualMode="preview-with-favicon" />
      <div
        class="sidebar-attachment-preview__state"
        style={{ "--preview-ratio": props.previewRatio }}
      >
        <Show when={props.downloadPending || props.imagePreview}>
          <AttachmentPreviewSkeleton />
        </Show>
        <Show when={props.imagePreview && props.downloadHref} keyed>
          {(src) => (
            <img
              class="sidebar-attachment-preview__image"
              src={src}
              alt={props.label}
              onLoad={(event) => {
                event.currentTarget.dataset.preview = "ready";
              }}
              onError={(event) => {
                event.currentTarget.dataset.preview = "error";
              }}
            />
          )}
        </Show>
        <Show when={!props.downloadPending}>
          <div class="sidebar-attachment-preview__unavailable">
            {t("chat.attachments.previewUnavailable")}
            <Show when={props.error}>{(error) => <span>{error()}</span>}</Show>
            <Show when={props.onRetry}>
              {(retry) => (
                <button class="btn btn--sm" type="button" onClick={() => retry()()}>
                  {t("common.retry")}
                </button>
              )}
            </Show>
          </div>
        </Show>
      </div>
      {props.children}
    </div>
  );
}
