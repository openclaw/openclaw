import type { JSX } from "@solidjs/web";
import { createMemo, Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { formatBytes } from "../../../lib/agents/display.ts";
import { formatDurationCompact } from "../../../lib/format-duration.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { attachmentAdmissionRef } from "./chat-attachment-admission-ref.ts";
import { attachmentContextCopyRef } from "./chat-attachment-context-copy.ts";
import { AttachmentFileIcon } from "./chat-attachment-file-icon-solid.tsx";
import {
  resolveAttachmentFileIcon,
  type AttachmentFileVisualMode,
} from "./chat-attachment-file-icon.ts";
import type { AttachmentItem } from "./chat-message-media.ts";

registerEnglishCatalog(registerChatComposerEnglish);
registerEnglishCatalog(registerChatMediaEnglish);
registerEnglishCatalog(registerChatMessageMetadataEnglish);

export type AttachmentCardHeaderOptions = {
  kind: AttachmentItem["attachment"]["kind"];
  label: string;
  mimeType?: string;
  sizeBytes?: number;
  durationMs?: number;
  onPlay?: () => void;
  downloadHref?: string;
  downloadPending?: boolean;
  downloadPendingFocusable?: boolean;
  onDownload?: () => void;
  loading?: boolean;
  expandLabel?: string;
  onExpand?: () => void;
  visualMode?: AttachmentFileVisualMode;
  voiceNote?: boolean;
};

const attachmentCardInteractiveSelector =
  "a, button, input, select, textarea, audio, video, iframe, [contenteditable='true'], [tabindex], [role='button']";

export function openAttachmentCardFromClick(
  event: MouseEvent,
  onOpen: (() => void) | undefined,
): void {
  if (!onOpen || event.defaultPrevented) {
    return;
  }
  for (const target of event.composedPath()) {
    if (target === event.currentTarget) {
      break;
    }
    if (target instanceof Element && target.matches(attachmentCardInteractiveSelector)) {
      return;
    }
  }
  onOpen();
}

const attachmentTypeLabels = new Map([
  ["audio", "chat.attachments.audio"],
  ["video", "chat.attachments.video"],
  ["image", "chat.attachments.attachedFile"],
]);

function prepareAttachmentCardHeader(options: AttachmentCardHeaderOptions) {
  const formattedSize =
    options.sizeBytes === undefined ? undefined : formatBytes(options.sizeBytes);
  const typeLabelKey = attachmentTypeLabels.get(options.kind);
  const typeLabel = typeLabelKey
    ? t(typeLabelKey)
    : resolveAttachmentFileIcon(options.label, options.mimeType).extensionLabel;
  const downloadLabel = options.kind === "document" ? t("chat.attachments.download") : "";
  return {
    compactPreview: options.visualMode === "preview-with-favicon",
    formattedSize,
    metadata: [
      typeLabel,
      formatDurationCompact(options.durationMs, { includeSeconds: true }),
      formattedSize,
    ]
      .filter(Boolean)
      .join(" · "),
    downloadLabel,
    downloadClass: `chat-assistant-attachment-card__action chat-assistant-attachment-card__download chat-assistant-attachment-card__download--ghost ${
      downloadLabel
        ? "chat-assistant-attachment-card__action--labeled"
        : options.onExpand !== undefined
          ? "chat-assistant-attachment-card__download--secondary"
          : ""
    } ${options.loading ? "skeleton" : ""}`,
    downloadTitle: t("chat.mediaPlayer.download", { filename: options.label }),
    expandLabel: options.expandLabel ?? t("chat.attachments.expand", { filename: options.label }),
  };
}

export function AttachmentPreviewSkeleton() {
  return (
    <div class="sidebar-attachment-preview__loading" role="status" aria-label={t("common.loading")}>
      <div class="skeleton skeleton-line" aria-hidden="true" />
      <div class="skeleton skeleton-line skeleton-line--long" aria-hidden="true" />
      <div class="skeleton skeleton-line skeleton-line--medium" aria-hidden="true" />
    </div>
  );
}

export function CompactAttachmentCard(
  props: AttachmentCardHeaderOptions & {
    elementRef?: (element: Element | undefined) => void;
    onFocus?: () => void;
    downloadRef?: (element: HTMLAnchorElement) => void;
  },
) {
  const ref = attachmentAdmissionRef(() => props.elementRef);
  const copyRef = attachmentContextCopyRef(() => ({
    name: props.label,
    href: props.onDownload || props.downloadPending ? undefined : props.downloadHref,
  }));
  return (
    <div
      ref={[ref, copyRef]}
      onFocusIn={() => props.onFocus?.()}
      class="chat-assistant-attachment-card chat-assistant-attachment-card--compact"
      data-openable={props.onPlay || props.onExpand ? "" : undefined}
      onClick={(event) => openAttachmentCardFromClick(event, props.onPlay ?? props.onExpand)}
    >
      <AttachmentCardHeader {...props} visualMode="large-placeholder" />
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

export function AttachmentCardHeader(
  props: AttachmentCardHeaderOptions & {
    expandRef?: (element: HTMLButtonElement) => void;
    downloadRef?: (element: HTMLAnchorElement) => void;
  },
) {
  const view = createMemo(() => prepareAttachmentCardHeader(props));
  const downloadContent = () => (
    <>
      {view().downloadLabel ? (
        <span class="chat-assistant-attachment-card__action-label">{view().downloadLabel}</span>
      ) : null}
      <Icon
        name="download"
        class={
          view().downloadLabel ? "chat-assistant-attachment-card__mobile-action-icon" : undefined
        }
      />
    </>
  );
  return (
    <div
      class={[
        "chat-assistant-attachment-card__header",
        { "chat-assistant-attachment-card__header--preview": view().compactPreview },
      ]}
    >
      <div class="chat-assistant-attachment-card__identity">
        <AttachmentFileIcon
          filename={props.label}
          mimeType={props.mimeType}
          mode={props.visualMode ?? "large-placeholder"}
          loading={props.loading}
        />
        <span
          class={[
            "chat-assistant-attachment-card__details",
            { "chat-assistant-attachment-card__details--preview": view().compactPreview },
          ]}
        >
          <span
            class={["chat-assistant-attachment-card__title", { skeleton: props.loading }]}
            title={props.label}
          >
            {props.label}
          </span>
          {view().compactPreview ? (
            view().formattedSize ? (
              <>
                <span class="chat-assistant-attachment-card__separator" aria-hidden="true">
                  ·
                </span>
                <span class={["chat-assistant-attachment-card__meta", { skeleton: props.loading }]}>
                  {view().formattedSize}
                </span>
              </>
            ) : null
          ) : (
            <span class="chat-assistant-attachment-card__meta">{view().metadata}</span>
          )}
        </span>
      </div>
      <span class="chat-assistant-attachment-card__actions">
        {props.voiceNote && !view().compactPreview ? (
          <span class="chat-assistant-attachment-badge">{t("chat.messages.voiceNote")}</span>
        ) : null}
        {props.onDownload ? (
          <button
            type="button"
            class={view().downloadClass}
            disabled={props.downloadPending}
            aria-label={view().downloadTitle}
            title={view().downloadTitle}
            onClick={() => props.onDownload?.()}
          >
            {downloadContent()}
          </button>
        ) : props.downloadHref || props.downloadPending ? (
          <a
            class={view().downloadClass}
            ref={(element) => props.downloadRef?.(element)}
            href={props.downloadPending ? undefined : props.downloadHref}
            aria-disabled={props.downloadPending ? "true" : undefined}
            tabindex={props.downloadPending && props.downloadPendingFocusable ? 0 : undefined}
            role="link"
            download={props.label}
            target="_blank"
            rel="noreferrer"
            aria-label={view().downloadTitle}
            title={view().downloadTitle}
          >
            {downloadContent()}
          </a>
        ) : null}
        <Show when={props.onPlay}>
          <button
            type="button"
            class="chat-assistant-attachment-card__action chat-assistant-attachment-card__action--labeled"
            aria-label={t("chat.mediaPlayer.play") + ": " + props.label}
            onClick={() => props.onPlay?.()}
          >
            <Icon name="play" />
            <span class="chat-assistant-attachment-card__action-label">
              {t("chat.mediaPlayer.play")}
            </span>
          </button>
        </Show>
        {props.onExpand !== undefined ? (
          <button
            type="button"
            class={[
              "chat-assistant-attachment-card__action chat-assistant-attachment-card__expand",
              {
                "chat-assistant-attachment-card__expand--icon": view().compactPreview,
                "chat-assistant-attachment-card__action--labeled": !view().compactPreview,
              },
            ]}
            ref={props.expandRef}
            aria-label={view().expandLabel}
            title={view().expandLabel}
            onClick={() => props.onExpand?.()}
          >
            {view().compactPreview ? (
              <Icon name="chevronsUpDown" />
            ) : (
              <>
                <span class="chat-assistant-attachment-card__action-label">
                  {t("chat.attachments.open")}
                </span>
                <Icon
                  name="chevronRight"
                  class="chat-assistant-attachment-card__mobile-action-icon"
                />
              </>
            )}
          </button>
        ) : null}
      </span>
    </div>
  );
}
