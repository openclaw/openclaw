import { createMemo, createSignal, For, Show, onSettled } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { useScrollState } from "../../../components/solid/scroll-state.ts";
import "../../../components/tooltip.ts";
import { registerChatAttachmentPreviewEnglish } from "../../../i18n/locales/en-chat-attachment-preview.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { registerSessionNavigationEnglish } from "../../../i18n/locales/en-session-navigation.ts";
import type { BrowserAnnotationAttachment, ChatAttachment } from "../../../lib/chat/chat-types.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { payloads } from "../attachment-payload-lifecycle.ts";
import { getChatAttachmentPreviewUrl } from "../attachment-payload-store.ts";
import type { ChatProps } from "../chat-view-frame.ts";
import { isPastedTextAttachment } from "../pasted-text-card.ts";
import { CompactAttachmentCard } from "./chat-attachment-card-solid.tsx";
import type { ChatAttachmentControlsProps } from "./chat-attachment-controls.types.ts";
import { removeDraftAttachment } from "./chat-attachment-draft.ts";
import { AttachmentRemove, CompactAttachmentFile } from "./chat-attachment-file.tsx";
import { AttachmentPreviewChip } from "./chat-attachment-preview-chip.tsx";
import type { AttachmentPreviewEntry } from "./chat-attachments.tsx";
import { ComposerPastedText } from "./chat-composer-pasted-text.tsx";
import { ChatSelectionAnnotations } from "./chat-selection-annotations.tsx";

registerEnglishCatalog(registerChatAttachmentPreviewEnglish);

registerEnglishCatalog(registerChatComposerEnglish);

registerEnglishCatalog(registerChatMediaEnglish);

registerEnglishCatalog(registerSessionNavigationEnglish);

function AttachmentImage(props: {
  attachment: ChatAttachment;
  alt: string;
  title: string;
  controls: ChatAttachmentControlsProps;
  buttonRef?: (element: HTMLButtonElement) => void;
}) {
  const src = () => getChatAttachmentPreviewUrl(props.attachment);
  const loaded = (event: Event & { currentTarget: HTMLImageElement }) => {
    const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
    const payload = payloads.get(props.attachment.id);
    if (payload && width && height && event.currentTarget.getAttribute("src") === src()) {
      payload.imageSize = { width, height };
    }
  };
  return (
    <Show when={src()}>
      {(source) => (
        <Show
          when={props.controls.onOpenImage}
          fallback={<img src={source()} alt={props.alt} onLoad={loaded} />}
        >
          <button
            ref={[props.buttonRef]}
            type="button"
            class="chat-message-image-button chat-attachment-image-button"
            aria-label={t("chat.imageLightbox.open", { title: props.title })}
            onClick={() => props.controls.onOpenImage?.({ src: source(), title: props.title })}
          >
            <img src={source()} alt={props.alt} onLoad={loaded} />
          </button>
        </Show>
      )}
    </Show>
  );
}

function BrowserAnnotationPreview(props: {
  attachment: ChatAttachment;
  annotation: BrowserAnnotationAttachment;
  controls: ChatAttachmentControlsProps;
}) {
  let previewButton: HTMLButtonElement | undefined;
  let removeButton: HTMLButtonElement | undefined;
  onSettled(() => {
    const button = previewButton ?? removeButton;
    return button
      ? props.controls.registerBrowserAnnotationFocus?.(props.attachment.id, button)
      : undefined;
  });
  const identity = () =>
    props.annotation.title.trim() ||
    props.annotation.displayUrl.trim() ||
    props.attachment.fileName ||
    t("chat.attachments.attachedFile");
  return (
    <div
      class="chat-attachment-thumb chat-attachment-thumb--browser-annotation"
      data-attachment-id={props.attachment.id}
      role="group"
      aria-label={`${t("chat.composer.browserAnnotation")}: ${identity()}`}
    >
      <div class="chat-browser-annotation-card__preview">
        <AttachmentImage
          buttonRef={(element) => {
            previewButton = element;
          }}
          attachment={props.attachment}
          alt={t("chat.composer.browserAnnotationPreview")}
          title={identity()}
          controls={props.controls}
        />
      </div>
      <div class="chat-attachment-file__body chat-browser-annotation-card__body">
        <span
          class="chat-attachment-file__name chat-browser-annotation-card__identity"
          title={identity()}
        >
          {identity()}
        </span>
        <span class="chat-attachment-file__meta chat-browser-annotation-card__meta">
          <span>
            {t(
              props.annotation.markedRegionCount === 1
                ? "chat.composer.browserAnnotationRegion"
                : "chat.composer.browserAnnotationRegions",
              { count: String(props.annotation.markedRegionCount) },
            )}
          </span>
        </span>
      </div>
      <AttachmentRemove
        buttonRef={(element) => {
          removeButton = element;
        }}
        label={t("chat.composer.removeBrowserAnnotation", { name: identity() })}
        disabled={props.controls.disabled}
        class="chat-attachment-remove chat-browser-annotation-card__remove"
        onClick={() =>
          props.controls.onRemoveAttachment
            ? props.controls.onRemoveAttachment(props.attachment)
            : removeDraftAttachment(props.attachment, props.controls)
        }
      />
    </div>
  );
}

function videoRetryTarget(attachment: ChatAttachment): string {
  return (
    attachment.fileName?.split(/[\\/]/u).at(-1)?.trim().replace(/\s+/gu, " ") ||
    t("chat.attachments.attachedFile")
  );
}

function AttachmentTile(props: {
  entry: AttachmentPreviewEntry;
  controls: ChatAttachmentControlsProps;
  retryLabel: string;
}) {
  const att = () => props.entry.attachment;
  const reading = () => props.entry.state === "reading";
  const failed = () => props.entry.state === "error";
  const preparing = () =>
    Boolean(
      props.entry.preparation || (props.entry.errorMessage && att().mimeType.startsWith("video/")),
    );
  const compressionLabel = () =>
    t(failed() ? "chat.attachments.retryCompression" : "chat.attachments.compressToFit");
  const failureLabel = () =>
    t(props.entry.errorMessage ?? "chat.attachments.readFailed", {
      names: att().fileName ?? t("chat.attachments.attachedFile"),
      more: "",
    });
  const removeLabel = () => {
    const name = att().fileName;
    return name?.trim()
      ? t("chat.composer.removeNamedAttachment", { name })
      : t("chat.composer.removeAttachment");
  };
  return (
    <Show
      when={att().browserAnnotation}
      fallback={
        <Show
          when={isPastedTextAttachment(att())}
          fallback={
            <div
              class={[
                "chat-attachment-thumb",
                {
                  "chat-attachment-thumb--preparation": preparing(),
                  "chat-attachment-thumb--video": att().mimeType.startsWith("video/"),
                  "chat-attachment-thumb--audio": att().mimeType.startsWith("audio/"),
                  "chat-attachment-thumb--file": !att().mimeType.startsWith("image/"),
                  "chat-attachment-thumb--error": failed(),
                },
              ]}
              aria-busy={reading() && props.entry.preparation !== "offer" ? "true" : "false"}
            >
              {preparing() ? (
                <CompactAttachmentFile
                  attachment={att()}
                  videoPreparation={{
                    state: failed() ? "error" : (props.entry.preparation ?? "offer"),
                    progress: props.entry.progress,
                  }}
                  metadata={
                    props.entry.preparation === "compressing" ? (
                      <span class="chat-attachment-file__type" role="status">
                        {t("chat.attachments.compressing", {
                          progress: String(Math.floor((props.entry.progress ?? 0) * 100)),
                        })}
                      </span>
                    ) : (
                      <span class="chat-attachment-file__type">
                        <button
                          type="button"
                          class="chat-attachment-compress"
                          aria-label={failed() ? props.retryLabel : undefined}
                          title={failed() ? undefined : t("chat.attachments.compressionHint")}
                          disabled={props.controls.disabled}
                          onClick={() => props.entry.read.compress?.()}
                        >
                          <span>{compressionLabel()}</span>
                        </button>
                      </span>
                    )
                  }
                />
              ) : reading() ? undefined : att().mimeType.startsWith("image/") &&
                getChatAttachmentPreviewUrl(att()) ? (
                <AttachmentImage
                  attachment={att()}
                  alt={att().fileName?.trim() || t("chat.composer.attachmentPreview")}
                  title={att().fileName?.trim() || t("chat.imageLightbox.untitled")}
                  controls={props.controls}
                />
              ) : (
                <Show
                  when={att().mimeType.startsWith("audio/") && getChatAttachmentPreviewUrl(att())}
                  fallback={<CompactAttachmentFile attachment={att()} />}
                >
                  {(source) => (
                    <>
                      <span class="chat-attachment-file__name" title={att().fileName}>
                        {att().fileName || t("chat.attachments.audio")}
                      </span>
                      <audio
                        controls
                        preload="metadata"
                        src={source()}
                        aria-label={att().fileName || t("chat.attachments.audio")}
                      />
                    </>
                  )}
                </Show>
              )}
              <Show when={preparing() && failed()}>
                <div class="chat-attachment-error" role="status">
                  {failureLabel()}
                </div>
              </Show>
              <Show when={reading() && !preparing()}>
                <span
                  class="chat-attachment-loading"
                  data-state="reading"
                  data-indeterminate={props.entry.progress === undefined ? "true" : "false"}
                  aria-hidden="true"
                >
                  <span class="chat-attachment-loading__icon" />
                  <span class="chat-attachment-loading__body">
                    <span class="chat-attachment-loading__title" />
                    <span class="chat-attachment-loading__line">
                      <span
                        style={{
                          transform:
                            props.entry.progress === undefined
                              ? undefined
                              : `scaleX(${props.entry.progress})`,
                        }}
                      />
                    </span>
                  </span>
                </span>
              </Show>
              <AttachmentRemove
                label={removeLabel()}
                disabled={props.controls.disabled}
                onClick={() => {
                  props.controls.attachmentReads?.remove(props.entry.read);
                  removeDraftAttachment(att(), props.controls);
                }}
              />
            </div>
          }
        >
          <ComposerPastedText attachment={att()} controls={props.controls} />
        </Show>
      }
    >
      {(annotation) => (
        <BrowserAnnotationPreview
          attachment={att()}
          annotation={annotation()}
          controls={props.controls}
        />
      )}
    </Show>
  );
}

export function AttachmentPreviewStrip(props: {
  entries: readonly AttachmentPreviewEntry[];
  controls: ChatAttachmentControlsProps;
}) {
  const entries = createMemo(() =>
    props.entries.filter(({ attachment }) => !attachment.selectionAnnotation),
  );
  const videoTargetCounts = createMemo(() => {
    const counts = new Map<string, number>();
    for (const { attachment } of entries()) {
      if (attachment.mimeType.startsWith("video/")) {
        const name = videoRetryTarget(attachment);
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    return counts;
  });
  const retryLabel = (attachment: ChatAttachment, index: number) => {
    const action = t("chat.attachments.retryCompression");
    const name = videoRetryTarget(attachment);
    return (videoTargetCounts().get(name) ?? 0) > 1
      ? t("chat.attachments.retryCompressionForAttachment", {
          action,
          position: String(index + 1),
          count: String(entries().length),
          name,
        })
      : `${action}: ${name}`;
  };
  return (
    <div
      class="chat-attachments-preview"
      data-disabled={props.controls.disabled ? "true" : undefined}
      ref={useScrollState(true)}
    >
      <ChatSelectionAnnotations {...props.controls} />
      <For each={entries()} keyed={(entry) => entry.attachment.id}>
        {(entry, index) => (
          <Show
            when={!entry().attachment.workContext}
            fallback={
              <AttachmentPreviewChip
                label={entry().attachment.fileName}
                icon={<Icon name="panelsTopLeft" />}
                removal={{
                  label: t("chat.composer.removeNamedAttachment", {
                    name: entry().attachment.fileName ?? "",
                  }),
                  disabled: Boolean(props.controls.disabled),
                  onRemove: () => removeDraftAttachment(entry().attachment, props.controls),
                }}
              />
            }
          >
            <AttachmentTile
              entry={entry()}
              controls={props.controls}
              retryLabel={retryLabel(entry().attachment, index())}
            />
          </Show>
        )}
      </For>
    </div>
  );
}

export function CatalogAttachmentCards(props: {
  files: ChatProps["catalogAttachments"];
  onDownload?: ChatProps["onDownloadCatalogAttachment"];
}) {
  return (
    <For each={props.files}>
      {(file) => {
        const [pending, setPending] = createSignal(false);
        const download = async () => {
          setPending(true);
          try {
            await props.onDownload?.(file, (payload) => {
              if (
                payload?.digest !== file.digest ||
                payload.data.length !== Math.ceil(file.sizeBytes / 3) * 4
              ) {
                throw new Error(t("chat.sessionRoute.catalogShareUnavailable"));
              }
              const bytes = Uint8Array.from(atob(payload.data), (char) => char.charCodeAt(0));
              if (bytes.byteLength !== file.sizeBytes) {
                throw new Error(t("chat.sessionRoute.catalogShareUnavailable"));
              }
              return new Blob([bytes], { type: file.mimeType });
            });
          } finally {
            setPending(false);
          }
        };
        return (
          <div class="chat-thread-inner">
            <CompactAttachmentCard
              kind="document"
              label={file.name}
              mimeType={file.mimeType}
              sizeBytes={file.sizeBytes}
              downloadPending={pending()}
              onDownload={() => void download()}
            />
          </div>
        );
      }}
    </For>
  );
}
