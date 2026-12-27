import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Loading, Show } from "solid-js";
import { IconButton } from "../../../components/solid/icon-button.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import "../../../components/tooltip.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { formatBytes } from "../../../lib/agents/display.ts";
import type { ChatAttachment } from "../../../lib/chat/chat-types.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { getChatAttachmentVideoPosterUrl } from "../attachment-payload-store.ts";
import type { ChatProps } from "../chat-view-frame.ts";
import { CompactAttachmentCard } from "./chat-attachment-card.tsx";
import { attachmentContextCopyRef } from "./chat-attachment-context-copy.ts";
import { resolveAttachmentFileIcon } from "./chat-attachment-file-icon.ts";

registerEnglishCatalog(registerChatComposerEnglish);

export function AttachmentRemove(props: {
  label: string;
  disabled?: boolean;
  onClick: (event: MouseEvent) => void;
  buttonRef?: (element: HTMLButtonElement) => void;
  class?: string;
}) {
  return (
    <IconButton
      ref={(element: HTMLButtonElement) => props.buttonRef?.(element)}
      class={props.class ?? "chat-attachment-remove"}
      icon="x"
      label={props.label}
      tooltip={false}
      disabled={props.disabled}
      onClick={(event) => props.onClick(event)}
    />
  );
}

type VideoPreparation = { state: "offer" | "compressing" | "error"; progress?: number };

function AttachmentVideoPreview(props: {
  attachment: ChatAttachment;
  preparation?: VideoPreparation;
}) {
  const poster = createMemo(
    async () => (await getChatAttachmentVideoPosterUrl(props.attachment)) ?? undefined,
  );
  return (
    <span class="chat-attachment-file__preview" aria-hidden="true">
      <Show
        when={props.preparation}
        fallback={
          <Loading on={props.attachment} fallback={<Icon name="play" />}>
            <Show when={poster()} fallback={<Icon name="play" />}>
              <img src={poster()} alt="" />
              <span class="chat-attachment-video__play">
                <Icon name="play" />
              </span>
            </Show>
          </Loading>
        }
      >
        {(preparation) => (
          <>
            <span
              class={[
                "chat-attachment-video__placeholder",
                { "chat-attachment-video__placeholder--error": preparation().state === "error" },
              ]}
            >
              {preparation().state === "compressing" ? (
                <svg class="chat-attachment-compression-progress" viewBox="0 0 24 24">
                  <circle
                    class="chat-attachment-compression-progress__track"
                    cx="12"
                    cy="12"
                    r="10.25"
                  />
                  <circle
                    cx="12"
                    cy="12"
                    r="10.25"
                    pathLength="100"
                    stroke-dasharray={`${(preparation().progress ?? 0) * 100} 100`}
                  />
                </svg>
              ) : (
                <Icon name={preparation().state === "error" ? "alertTriangle" : "play"} />
              )}
            </span>
          </>
        )}
      </Show>
    </span>
  );
}

export function CompactAttachmentFile(props: {
  attachment: ChatAttachment;
  label?: string;
  metadata?: JSX.Element;
  videoPreparation?: VideoPreparation;
  onOpen?: () => void;
}) {
  let openButton: HTMLButtonElement | undefined;
  const icon = createMemo(() =>
    resolveAttachmentFileIcon(props.attachment.fileName ?? "attachment", props.attachment.mimeType),
  );
  const name = () => props.label ?? props.attachment.fileName ?? t("chat.attachments.attachedFile");
  const copyRef = attachmentContextCopyRef(() => ({ name: name() }));
  const content = () => (
    <div
      ref={copyRef}
      class={["chat-attachment-file", { "chat-attachment-file--video": icon().family === "video" }]}
      onClick={(event: MouseEvent) => {
        if (event.target instanceof Element && !event.target.closest("button")) {
          props.onOpen?.();
        }
      }}
    >
      {icon().family === "video" ? (
        <AttachmentVideoPreview
          attachment={props.attachment}
          preparation={props.videoPreparation}
        />
      ) : (
        <span class="chat-attachment-file__icon" data-family={icon().family}>
          <Icon name={icon().family === "audio" ? "music" : "fileText"} />
        </span>
      )}
      <span class="chat-attachment-file__body">
        {props.onOpen ? (
          <button
            ref={(element) => (openButton = element)}
            class="chat-attachment-file__name chat-attachment-file__open"
            type="button"
            title={name()}
            onClick={() => props.onOpen?.()}
          >
            {name()}
          </button>
        ) : (
          <span class="chat-attachment-file__name">{name()}</span>
        )}
        {props.metadata ?? (
          <span class="chat-attachment-file__type">
            {icon().extensionLabel}
            {icon().family === "video" && props.attachment.sizeBytes !== undefined
              ? ` · ${formatBytes(props.attachment.sizeBytes)}`
              : ""}
          </span>
        )}
      </span>
    </div>
  );
  return (
    <Show
      when={props.label !== undefined}
      fallback={
        <openclaw-tooltip
          prop:content={name()}
          prop:descriptionTarget={props.onOpen ? () => openButton ?? null : undefined}
        >
          {content()}
        </openclaw-tooltip>
      }
    >
      {content()}
    </Show>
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
            await props.onDownload?.(file);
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
