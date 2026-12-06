import { For, Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import type { ChatAttachmentControlsProps } from "./chat-attachment-controls.types.ts";
import { dispatchChatCommentAction } from "./chat-comment-actions.runtime.ts";
import { CommentPreviewChip, CommentPreviewRow } from "./chat-comment-preview.tsx";

export function ChatSelectionAnnotationRows(props: ChatAttachmentControlsProps) {
  let preview: HTMLElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  const deleteButtons = new Map<string, HTMLButtonElement>();
  const deleteRef = (id: string) =>
    elementRef((element: HTMLButtonElement) => {
      deleteButtons.set(id, element);
      return () => {
        if (deleteButtons.get(id) === element) {
          deleteButtons.delete(id);
        }
      };
    });
  const focusDelete = (id: string) => {
    if (preview?.isConnected && preview.hasAttribute("open")) {
      deleteButtons.get(id)?.focus({ preventScroll: true });
    }
  };
  const comments = () =>
    props.attachments?.filter((attachment) => attachment.selectionAnnotation) ?? [];
  const disabled = () => Boolean(props.disabled || props.readSignal?.aborted);
  return (
    <Show when={comments().length > 0}>
      <CommentPreviewChip
        previewRef={(element) => (preview = element)}
        triggerRef={(element) => (trigger = element)}
        count={comments().length}
        removal={{
          onRemove: (event) => dispatchChatCommentAction(event, undefined, "delete-all"),
          disabled: disabled(),
        }}
      >
        <ol class="chat-comment-preview__list" role="list">
          <For each={comments()} keyed={(attachment) => attachment.id}>
            {(attachment, index) => {
              return (
                <Show when={attachment().selectionAnnotation}>
                  {(annotation) => (
                    <CommentPreviewRow comment={annotation()}>
                      <span class="chat-comment-preview__actions">
                        <Show when={props.commentsEditable !== false}>
                          <button
                            type="button"
                            aria-label={t("chat.messages.editAnnotation", {
                              number: String(index() + 1),
                            })}
                            disabled={disabled()}
                            onClick={(event) =>
                              dispatchChatCommentAction(event, attachment().id, "edit", {
                                anchor: trigger,
                              })
                            }
                          >
                            <Icon name="pencil" />
                          </button>
                        </Show>
                        <button
                          ref={[deleteRef(attachment().id)]}
                          type="button"
                          data-comment-delete={attachment().id}
                          aria-label={t("chat.messages.deleteAnnotation")}
                          disabled={disabled()}
                          onClick={(event) =>
                            dispatchChatCommentAction(event, attachment().id, "delete", {
                              focusDelete,
                            })
                          }
                        >
                          <Icon name="trash" />
                        </button>
                      </span>
                    </CommentPreviewRow>
                  )}
                </Show>
              );
            }}
          </For>
        </ol>
      </CommentPreviewChip>
    </Show>
  );
}
