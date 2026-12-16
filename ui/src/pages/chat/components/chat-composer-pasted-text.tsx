import { createMemo, For, Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { PersonReferenceLabel } from "../../../components/solid/person-reference-label.tsx";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import type { ChatAttachment } from "../../../lib/chat/chat-types.ts";
import { MAX_HUMAN_MENTIONS } from "../../../lib/chat/human-mentions.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { showToast } from "../../../lib/toast.ts";
import {
  getChatAttachmentDataUrl,
  getChatAttachmentPreviewUrl,
} from "../attachment-payload-store.ts";
import { foldPastedTextAttachments, readPastedText } from "../pasted-text-card.ts";
import type { ChatAttachmentControlsProps } from "./chat-attachment-controls.types.ts";
import { currentAttachments, removeDraftAttachment } from "./chat-attachment-draft.ts";
import { AttachmentRemove } from "./chat-attachment-file.tsx";
import { ChatPastedText } from "./chat-pasted-text.tsx";
import "../../../styles/chat/person-reference.css";

registerEnglishCatalog(registerChatComposerEnglish);

function showPastedTextInComposer(att: ChatAttachment, props: ChatAttachmentControlsProps): void {
  const text = readPastedText(att);
  if (!text || !props.onDraftChange) {
    return;
  }
  const draft = foldPastedTextAttachments(
    props.getDraft?.() ?? props.draft ?? "",
    [att],
    props.getMentions?.() ?? props.mentions ?? [],
  );
  if (draft.mentions.length > MAX_HUMAN_MENTIONS) {
    showToast({ severity: "error", message: t("chat.mentions.limit") });
    return;
  }
  removeDraftAttachment(att, props);
  if (draft.mentions.length) {
    props.onDraftChange(draft.text, draft.mentions);
  } else {
    props.onDraftChange(draft.text);
  }
}

export function ComposerPastedText(componentProps: {
  attachment: ChatAttachment;
  controls: ChatAttachmentControlsProps;
}) {
  const recipients = createMemo(() => {
    const draft = foldPastedTextAttachments("", [componentProps.attachment]);
    return draft.mentions.map((mention) => ({
      profileId: mention.profileId,
      label: draft.text.slice(mention.start, mention.end),
    }));
  });
  const current = () =>
    componentProps.controls.readSignal?.aborted
      ? undefined
      : currentAttachments(componentProps.controls).find(
          (item) => item.id === componentProps.attachment.id,
        );
  const removeLabel = () =>
    componentProps.attachment.fileName?.trim()
      ? t("chat.composer.removeNamedAttachment", { name: componentProps.attachment.fileName })
      : t("chat.composer.removeAttachment");
  const remove = () => {
    if (!current() || componentProps.controls.disabled) {
      return;
    }
    removeDraftAttachment(componentProps.attachment, componentProps.controls);
  };
  const restoreAction = () => (
    <>
      <Show when={recipients().length > 0}>
        <span class="chat-attachment-recipients">
          <For each={recipients()}>
            {(person) => (
              <span class="markdown-person-reference">
                <PersonReferenceLabel profileId={person.profileId} label={person.label} />
              </span>
            )}
          </For>
        </span>
      </Show>
      <button
        class="chat-attachment-text-action"
        type="button"
        disabled={componentProps.controls.disabled}
        onClick={() => {
          const attachment = current();
          if (attachment && !componentProps.controls.disabled) {
            showPastedTextInComposer(attachment, componentProps.controls);
          }
        }}
      >
        {t("chat.attachments.showInTextField")}
      </button>
    </>
  );
  const composerAction = restoreAction();
  const composerRemoveAction = (
    <AttachmentRemove
      label={removeLabel()}
      disabled={componentProps.controls.disabled}
      onClick={remove}
    />
  );
  const open = () => {
    if (!current()) {
      return;
    }
    componentProps.controls.onOpenSidebar?.({
      kind: "attachment",
      attachmentKind: "document",
      title: componentProps.attachment.fileName ?? t("chat.attachments.pastedText"),
      mimeType: "text/plain",
      plainText: true,
      sourceIdentity: componentProps.attachment.id,
      resolveSource: () => {
        const attachment = current();
        if (!attachment) {
          return { status: "unavailable" };
        }
        const src = getChatAttachmentPreviewUrl(attachment);
        return src
          ? { status: "ready", src, sizeBytes: attachment.sizeBytes }
          : { status: "unavailable" };
      },
      renderActions: () => (
        <>
          {restoreAction()}
          <button
            class="btn btn--sm"
            type="button"
            aria-label={removeLabel()}
            disabled={componentProps.controls.disabled}
            onClick={remove}
          >
            <Icon name="trash" />
          </button>
        </>
      ),
    });
  };
  return (
    <ChatPastedText
      src={getChatAttachmentDataUrl(componentProps.attachment) ?? undefined}
      sizeBytes={componentProps.attachment.sizeBytes}
      scope={componentProps.attachment.id}
      onOpen={open}
      composerAction={composerAction}
      composerRemoveAction={composerRemoveAction}
    />
  );
}
