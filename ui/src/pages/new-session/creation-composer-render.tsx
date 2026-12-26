import { createMemo, Show } from "solid-js";
import { createFooterControlRef } from "../../app/shell-layout-traits-solid.tsx";
import type { ImageLightboxItem } from "../../components/image-lightbox.types.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import type { HumanMention } from "../../lib/chat/chat-types.ts";
import { focusComposerInput } from "../../lib/composer-input.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { resolveChatAttachmentLimits } from "../chat/components/chat-attachment-admission.ts";
import { createChatAttachmentDropHandlers } from "../chat/components/chat-attachments.ts";
import { createComposerQuestions } from "../chat/components/chat-composer-questions.ts";
import { getChatComposerState } from "../chat/components/chat-composer-state.ts";
import type { ChatComposerProps } from "../chat/components/chat-composer-types.ts";
import { ChatComposer, resetChatComposerState } from "../chat/components/chat-composer.tsx";
import type { CreationComposer as CreationComposerOwner } from "./creation-composer.ts";

export function CreationComposer(props: {
  composer: CreationComposerOwner | undefined;
  mobileComposer?: boolean;
  onOpenImage: (item: ImageLightboxItem) => void;
}) {
  const owner = createMemo(() => {
    const composer = props.composer;
    return composer ? projectOwner(composer, (current) => current) : undefined;
  });
  const visible = createMemo(() => {
    const composer = owner()?.read();
    return composer?.canDisplay() ? composer : undefined;
  });
  return (
    <Show when={visible()} keyed>
      {(composer) => {
        const footerControl = createFooterControlRef();
        const prepared = createMemo<ChatComposerProps>(() => {
          owner()?.read();
          const onOpenImage = props.onOpenImage;
          const { context, attachmentDraft } = composer;
          const reads = attachmentDraft.reads;
          const signal = reads.readSignal;
          const paneId = "creation-" + composer.id;
          composer.releasePresentation = () => resetChatComposerState(paneId);
          composer.focusInput = () => {
            const textarea = getChatComposerState(paneId).composerTextarea;
            if (textarea?.isConnected) {
              focusComposerInput(textarea, { preventScroll: true });
            }
          };
          const mentionDirectory = composer.mentionDirectory?.();
          composer.flushInput = () => {
            const textarea = getChatComposerState(paneId).composerTextarea;
            if (textarea?.isConnected && textarea.value !== composer.message) {
              composer.setMessage(textarea.value);
            }
          };
          return {
            paneId,
            sessionKey: paneId,
            currentAgentId: composer.agentId,
            connected:
              (composer.acceptsCommands || mentionDirectory !== undefined) &&
              context.gateway.snapshot.phase === "connected",
            sessionAdmitted: false,
            canCompose: true,
            canSend: true,
            disabledReason: null,
            sending: false,
            messages: [],
            stream: null,
            queue: composer.inputs,
            draft: composer.message,
            draftSource: composer.composerDraft,
            getDraft: () => composer.message,
            mentions: composer.mentions,
            getMentions: () => composer.mentions,
            mentionsUnsupported: composer.incognito,
            ...(mentionDirectory ? { mentionDirectory } : {}),
            ...(composer.prepareDictationSession
              ? {
                  gatewayClient: context.gateway.snapshot.client ?? null,
                  prepareDictationSession: composer.prepareDictationSession,
                }
              : {}),
            incognito: composer.incognito,
            modelCatalog: [],
            modelSwitching: false,
            sessions: null,
            assistantName: composer.assistantName,
            sendShortcut: context.theme?.settings.chatSendShortcut,
            uploadConfig: context.config,
            attachmentLimits: resolveChatAttachmentLimits(context.gateway.snapshot.hello?.policy),
            attachments: attachmentDraft.attachments,
            getAttachments: () => attachmentDraft.attachments,
            attachmentReads: reads,
            pendingAttachmentReads: reads.pendingReads,
            getPendingAttachmentReads: () => reads.pendingReads,
            readSignal: signal,
            onPendingReadsChange: (delta) => reads.updatePending(signal, delta),
            onAttachmentsChange: (attachments) => {
              if (composer.canDisplay()) {
                attachmentDraft.replace(attachments);
              }
            },
            onDraftChange: (message: string, mentions?: readonly HumanMention[]) =>
              composer.setMessage(message, mentions),
            onSend: () => {
              composer.enqueue();
            },
            onQueueRemove: (id) => composer.remove(id),
            onOpenImage,
          };
        });
        const questions = createComposerQuestions("creation-" + composer.id, prepared);
        const drop = createMemo(() =>
          createChatAttachmentDropHandlers({ ...prepared(), canCompose: true }),
        );
        const setupStatus = () => owner()?.read().setupStatus;
        const error = () => {
          owner()?.read();
          return composer.error ?? composer.recovery?.error;
        };
        const errorAction = () => {
          owner()?.read();
          return composer.recovery;
        };
        return (
          <section
            ref={footerControl}
            class="creation-composer"
            aria-label={t("newSession.followUps")}
            onDrop={(event) => drop().onDrop(event)}
            onDragEnter={(event) => drop().onDragenter(event)}
            onDragLeave={(event) => drop().onDragleave(event)}
            onDragOver={(event) => drop().onDragover(event)}
          >
            <Show when={setupStatus()}>
              {(status) => (
                <InlineAlert
                  tone="info"
                  action={
                    <Show when={status().check}>
                      <button
                        type="button"
                        class="btn btn--sm"
                        onClick={() => status().check?.read()}
                      >
                        {status().check?.label}
                      </button>
                    </Show>
                  }
                >
                  {status().message}
                </InlineAlert>
              )}
            </Show>
            <Show when={error()}>
              <InlineAlert
                tone="danger"
                role="alert"
                action={
                  <Show when={errorAction()}>
                    <button
                      type="button"
                      class="btn btn--sm"
                      disabled={errorAction()?.pending}
                      onClick={() => errorAction()?.retry()}
                    >
                      {errorAction()?.label}
                    </button>
                  </Show>
                }
              >
                {error()}
              </InlineAlert>
            </Show>
            <ChatComposer
              {...prepared()}
              questions={questions}
              mobileComposer={props.mobileComposer}
            />
          </section>
        );
      }}
    </Show>
  );
}
