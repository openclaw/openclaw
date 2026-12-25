import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { JSX } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createSignal,
  lazy,
  For,
  Match,
  Show,
  Switch,
  type Accessor,
  refresh,
  untrack,
  useContext,
} from "solid-js";
import { readMessageWorkContext } from "../../../../../src/chat/work-context.js";
import { readAssistantSpokenResponse } from "../../../../../src/shared/assistant-display-content.ts";
import { toSanitizedMarkdownHtml } from "../../../components/markdown.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerChatToolLabelsEnglish } from "../../../i18n/locales/en-chat-tool-labels.ts";
import {
  resolveMessageDisplayMarkdown,
  type ChatMessageRenderPreparation,
} from "../../../lib/chat/message-display.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import { assistantMessageIsInterrupted } from "../chat-assistant-reply.ts";
import "../../../components/solid/person-reference.tsx";
import { usePanePresentation } from "../chat-pane-presentation.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import { AsyncQuestionSummary } from "./chat-async-question-summary.tsx";
import { ChatBubbleActivity } from "./chat-bubble-activity-view.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { OmittedMedia, PairingQrNotices } from "./chat-message-attachment-status-solid.tsx";
import type { GroupedMessageOptions } from "./chat-message-bubble-options.ts";
import {
  prepareGroupedMessage,
  type MessageContentProps as ContentProps,
} from "./chat-message-bubble-presentation.ts";
import {
  AssistantViews,
  BubbleToolCards,
  InlineToolCards,
  ToolMessage,
} from "./chat-message-bubble-tools.tsx";
import { MessageWorkContext } from "./chat-message-context-view.tsx";
import {
  AssistantAttachments,
  ChatClawHubCard,
  ChatTemplatePluginCards,
  AutomationCreationCard,
  MessageAttachment,
} from "./chat-message-deferred.tsx";
import { MessageImages } from "./chat-message-images-solid.tsx";
import type { MarkdownMedia, PositionedMedia } from "./chat-message-media-markdown.ts";
import { prepareMarkdownMedia } from "./chat-message-media-markdown.ts";
import {
  type AttachmentItem,
  schedulePairingQrExpiryRefresh,
  observeChatMediaResourceSubscriber,
  releaseChatMediaResourceOwner,
} from "./chat-message-media.ts";
import {
  ForwardedDescriptionDisclosure,
  MarkdownText,
  MessageJson,
  MessageMarkdown,
} from "./chat-message-text-view.tsx";
import { ReplyLineView } from "./chat-reply-attribution.tsx";
import { ChatRowDisplayContext } from "./chat-row-display-context.ts";
import { registerChatSearchTextBlock } from "./chat-search-highlight.ts";
import type { SidebarContent } from "./chat-sidebar-content-types.ts";
import { ChatSpokenResponse, ChatSpokenResponseLabel, Caption } from "./chat-spoken-response.tsx";
import { TranscriptMessageElementsContext } from "./chat-transcript-message-elements.ts";
import { WorkspaceConflictTranscriptMessage } from "./chat-workspace-conflict.tsx";
import { SubmittedAppContext } from "./submitted-app-context.tsx";

registerEnglishCatalog(registerChatToolLabelsEnglish);

registerEnglishCatalog(registerChatComposerEnglish);
registerEnglishCatalog(registerChatSessionEnglish);

registerEnglishCatalog(registerChatMessageMetadataEnglish);

const RecordingApiKeyNotice = lazy(() => import("./chat-read-aloud-status.tsx"), {
  export: "RecordingApiKeyNotice",
});
const PluginInlineView = lazy(() => import("../../../plugins/control-ui-inline-view.tsx"), {
  export: "PluginInlineView",
});

function SavedSpeech(props: { text: string | null | undefined }) {
  return (
    <span class="chat-text" ref={elementRef(registerChatSearchTextBlock)}>
      {props.text}
    </span>
  );
}

export function GroupedMessage(props: {
  preparation: ChatMessageRenderPreparation;
  messageKey: string;
  options: GroupedMessageOptions;
  onOpenSidebar?: (content: SidebarContent) => void;
  reactions?: JSX.Element;
}) {
  const refreshMedia = () => void refresh(state);
  const state = createMemo(() =>
    prepareGroupedMessage(props.preparation, props.messageKey, props.options, props.onOpenSidebar),
  );
  const messageElements = useContext(TranscriptMessageElementsContext);
  const liveSpeech = () =>
    props.options.liveSpeech?.(persistedMessageEntryId(props.preparation.message));
  const savedSpeech = () => readAssistantSpokenResponse(props.preparation.message);
  const initialMessageKey = untrack(() => props.messageKey);
  createEffect(
    () => [props.options.mediaOwner, props.messageKey, state().nextPairingQrExpiresAt] as const,
    ([owner, key, expiresAt]) => {
      if (expiresAt === undefined) {
        return undefined;
      }
      observeChatMediaResourceSubscriber(owner, refreshMedia);
      schedulePairingQrExpiryRefresh(key, expiresAt, refreshMedia);
      return () => releaseChatMediaResourceOwner(refreshMedia);
    },
  );
  return (
    <ChatRowDisplayContext
      value={() =>
        props.options.displayFacts?.forRow(persistedMessageEntryId(props.preparation.message))
      }
    >
      <Show
        when={state().workspaceConflict}
        fallback={
          <Show when={!state().empty}>
            {(_visible) => {
              const entryRef = messageElements?.forKey(initialMessageKey);
              const bindEntry = elementRef((element) => {
                entryRef?.(element);
                return () => entryRef?.(undefined);
              });
              return (
                <>
                  <div
                    class={state().bubbleClasses}
                    ref={[bindEntry]}
                    aria-busy={props.options.pendingDelivery ? "true" : undefined}
                    data-message-id={props.messageKey}
                    data-file-session-key={props.options.fileLinkSessionKey}
                    data-entry-id={props.options.entryId || undefined}
                    data-message-text={state().actionText || undefined}
                    prop:messageActions={props.options.messageActions}
                  >
                    <Show when={props.options.replyLine}>
                      <ReplyLineView
                        line={props.options.replyLine!}
                        actions={props.options}
                        inline
                      />
                    </Show>
                    <Switch>
                      <Match when={props.options.forwardedDescription}>
                        <ForwardedDescriptionDisclosure
                          description={props.options.forwardedDescription!.text}
                          expanded={props.options.isToolMessageExpanded?.(
                            props.options.forwardedDescription!.disclosureId,
                          )}
                          searchResult={props.options.searchResult}
                          onToggle={
                            props.options.onToggleToolMessageExpanded &&
                            ((wasExpanded) =>
                              props.options.onToggleToolMessageExpanded?.(
                                props.options.forwardedDescription!.disclosureId,
                                wasExpanded,
                              ))
                          }
                        >
                          <BubbleContents
                            state={state}
                            messageKey={props.messageKey}
                            options={props.options}
                            onOpenSidebar={props.onOpenSidebar}
                          />
                        </ForwardedDescriptionDisclosure>
                      </Match>
                      <Match when={state().standaloneSpeech}>
                        <ChatSpokenResponseLabel />
                        <SavedSpeech text={state().markdown} />
                      </Match>
                      <Match when={state().voiceTranscript || state().talkProgress}>
                        <ChatBubbleActivity
                          label={
                            state().voiceTranscript
                              ? t("chat.messages.voiceTranscript")
                              : t("chat.messages.talkProgress")
                          }
                          open={props.options.searchResult}
                        >
                          <BubbleContents
                            state={state}
                            messageKey={props.messageKey}
                            options={props.options}
                            onOpenSidebar={props.onOpenSidebar}
                          />
                        </ChatBubbleActivity>
                      </Match>
                      <Match when={state().onlyToolCards}>
                        <InlineToolCards
                          cards={state().toolCards}
                          options={state().toolRenderOptions}
                        />
                      </Match>
                      <Match when={state().isStandaloneToolMessage}>
                        <ToolMessage
                          {...props}
                          state={state}
                          renderContents={() => <BubbleContents {...props} state={state} />}
                        />
                      </Match>
                      <Match when={true}>
                        {}
                        <BubbleContents
                          state={state}
                          messageKey={props.messageKey}
                          options={props.options}
                          onOpenSidebar={props.onOpenSidebar}
                        />
                      </Match>
                    </Switch>
                    <Show
                      when={
                        state().sourceRole === "assistant" &&
                        assistantMessageIsInterrupted(state().message)
                      }
                    >
                      <div
                        class="chat-tasks-status chat-turn-recap chat-turn-recap--continuation"
                        role="status"
                      >
                        {t("chat.composer.runInterrupted")}
                      </div>
                    </Show>
                    {props.reactions}
                  </div>
                  <Show when={savedSpeech() || liveSpeech()}>
                    <ChatSpokenResponse>
                      <Show when={liveSpeech()} fallback={<SavedSpeech text={savedSpeech()} />}>
                        {(entry) => <Caption entry={entry()} />}
                      </Show>
                    </ChatSpokenResponse>
                  </Show>
                  <Show when={props.options.pendingDelivery}>
                    <span class="chat-pending-description sr-only">
                      {t("chat.queue.states.waitingToSend")}
                    </span>
                  </Show>
                  <Show when={readMessageWorkContext(state().message)}>
                    <MessageWorkContext message={state().message} />
                  </Show>
                </>
              );
            }}
          </Show>
        }
      >
        {(conflict) => {
          const entryRef = messageElements?.forKey(initialMessageKey);
          const bindEntry = elementRef((element) => {
            entryRef?.(element);
            return () => entryRef?.(undefined);
          });
          return (
            <WorkspaceConflictTranscriptMessage
              conflict={conflict()}
              messageKey={props.messageKey}
              entryId={props.options.entryId}
              ref={bindEntry}
            />
          );
        }}
      </Show>
    </ChatRowDisplayContext>
  );
}

function MessageText(props: ContentProps) {
  const OrderedMedia = (media: { item: PositionedMedia }) => (
    <Show
      when={media.item.type === "clawhub" ? media.item : undefined}
      fallback={
        <Show
          when={media.item.type === "image" ? media.item.image : undefined}
          fallback={
            <AssistantAttachments
              attachments={
                media.item.type === "image" || media.item.type === "clawhub" ? [] : [media.item]
              }
              options={props.state().imageRenderOptions}
              onOpenSidebar={props.onOpenSidebar}
              onAssistantAttachmentLoaded={props.options.onAssistantAttachmentLoaded}
            />
          }
        >
          {(image) => (
            <MessageImages images={[image()]} options={props.state().imageRenderOptions} />
          )}
        </Show>
      }
    >
      {(card) => (
        <ChatClawHubCard
          recommendation={card()}
          agentId={props.options.agentId}
          sessionKey={props.options.sessionKey}
        />
      )}
    </Show>
  );
  const prepared = createMemo(() => {
    const state = props.state();
    const options = {
      ...props.options,
      role: state.isStandaloneToolMessage && !state.renderInOrder ? "tool" : state.normalizedRole,
    };
    let text = state.bodyMarkdown;
    let media: MarkdownMedia | undefined;
    if (!state.asyncQuestions && state.renderInOrder) {
      const ordered = prepareMarkdownMedia(state.orderedContent, OrderedMedia);
      text = resolveMessageDisplayMarkdown(state.message, {
        ...state.normalizedMessage,
        content: [{ type: "text", text: ordered.markdown }],
      });
      options.assistantMessageDisclosure = state.disclosure
        ? { ...state.disclosure, markdown: text }
        : undefined;
      media = { ...ordered.media, text: state.bodyMarkdown ?? "" };
    }
    return { text, options, media, json: state.renderInOrder ? null : state.jsonResult };
  });
  return (
    <Switch>
      <Match when={props.state().asyncQuestions}>
        <AsyncQuestionSummary
          questions={props.state().asyncQuestions!}
          presentation={props.options.asyncQuestions!}
        />
      </Match>
      <Match when={prepared().json}>
        <MessageJson
          json={prepared().json!}
          messageKey={props.messageKey}
          options={prepared().options}
          markdownOptions={props.state().markdownRenderOptions}
        />
      </Match>
      <Match when={prepared().text}>
        <MessageMarkdown
          onOpenImage={(item, index) =>
            props.state().imageRenderOptions.openInlineImage(index, item.src)
          }
          markdown={prepared().text ?? ""}
          messageKey={props.messageKey}
          options={prepared().options}
          markdownOptions={props.state().markdownRenderOptions}
          media={prepared().media}
        />
      </Match>
    </Switch>
  );
}

function MessageAvatar(props: { render?: () => JSX.Element }) {
  return (
    <Show when={props.render} keyed>
      {(render) => render()}
    </Show>
  );
}

function VideoPreview(
  props: ContentProps & { item: Accessor<AttachmentItem | undefined>; gallery: boolean },
) {
  const parentPresented = useContext(ContentPresentation);
  const presented = usePanePresentation(
    () => parentPresented() && (props.options.transcriptVisible ?? true),
  );
  const identity = createMemo(() => props.item()?.attachment.url);
  const [playing, setPlaying] = createSignal(() => {
    identity();
    presented();
    return false;
  });
  return (
    <div
      class={["chat-image-frame chat-video-preview", { "chat-video-preview--active": playing() }]}
    >
      <Show when={props.item()}>
        {(item) => (
          <Show when={presented()}>
            <MessageAttachment
              item={item()}
              options={props.state().imageRenderOptions}
              onOpenSidebar={props.onOpenSidebar}
              onAssistantAttachmentLoaded={props.options.onAssistantAttachmentLoaded}
              presentation={playing() ? "inline" : "preview"}
              gallery={props.gallery}
              onPlay={() => setPlaying(true)}
            />
          </Show>
        )}
      </Show>
    </div>
  );
}

function MessageReasoning(props: Pick<ContentProps, "state" | "options" | "messageKey">) {
  const disclosureId = () => `reasoning:${props.messageKey}`;
  const open = () => props.options.isUserMessageExpanded?.(disclosureId()) ?? false;
  const thinking = () => props.options.isStreaming && !props.state().bodyMarkdown;
  return (
    <div class="chat-reasoning">
      <button
        class="chat-inline-disclosure"
        type="button"
        aria-expanded={open() ? "true" : "false"}
        aria-label={t("chat.view.reasoning")}
        onClick={() => props.options.onToggleUserMessageExpanded?.(disclosureId())}
      >
        <span class="chat-tool-msg-summary__icon" aria-hidden="true">
          <Icon name="brain" />
        </span>
        <span>{open() ? t("chat.view.reasoning") : ""}</span>
        <span class="chat-tool-row__chevron" aria-hidden="true">
          <Icon name="chevronRight" />
        </span>
      </button>
      <MarkdownText
        class={
          open()
            ? "chat-thinking"
            : `chat-thinking chat-thinking--preview${thinking() ? " text-shimmer" : ""}`
        }
        inert={!open()}
        content={toSanitizedMarkdownHtml(props.state().reasoningMarkdown ?? "", {
          codeBlockInteraction: "interactive",
        })}
      />
    </div>
  );
}

function BubbleContents(props: ContentProps) {
  const audioKeyRequired = () => {
    const message = asNullableRecord(props.state().message);
    const provider = asNullableRecord(message?.["__openclaw"])?.audioApiKeyRequired;
    return props.state().normalizedRole === "user" && typeof provider === "string"
      ? provider
      : undefined;
  };
  const images = () =>
    props.state().renderInOrder ? props.state().supplementalImages : props.state().images;
  const previewCount = createMemo(() => props.state().videoPreviews.length);
  const previews = createMemo(() =>
    Array.from({ length: previewCount() }, (_, index) => (gallery: Accessor<boolean>) => (
      <VideoPreview
        {...props}
        gallery={gallery()}
        item={() => props.state().videoPreviews[index]}
      />
    )),
  );
  const hasText = () =>
    Boolean(props.state().bodyMarkdown || props.state().asyncQuestions || props.state().jsonResult);
  return (
    <>
      <Show when={props.state().sourceRole === "assistant"}>
        <Show when={props.state().automationPlan}>
          {(plan) => <AutomationCreationCard plan={plan()} />}
        </Show>
        <ChatTemplatePluginCards notices={props.state().templatePluginCards} />
        <For each={props.state().clawHubCards} keyed={(card) => card.id}>
          {(card) => (
            <ChatClawHubCard
              recommendation={card()}
              agentId={props.options.agentId}
              sessionKey={props.options.sessionKey}
            />
          )}
        </For>
      </Show>
      <PairingQrNotices count={props.state().expiredPairingQrCount} />
      <Show when={images().length > 0 || previewCount() > 0}>
        <MessageImages
          images={images()}
          options={props.state().imageRenderOptions}
          previews={previews()}
        />
      </Show>
      <OmittedMedia items={props.state().omittedMedia} />
      <AssistantAttachments
        attachments={
          props.state().renderInOrder
            ? props.state().supplementalAttachments
            : props.state().cardAttachments
        }
        options={props.state().imageRenderOptions}
        onOpenSidebar={props.onOpenSidebar}
        onAssistantAttachmentLoaded={props.options.onAssistantAttachmentLoaded}
        inlinePlayback={props.state().normalizedRole === "assistant"}
        inlineComments={props.state().inlineComments}
      />
      <Show when={audioKeyRequired()}>
        {(provider) => (
          <ChatLazyBoundary>
            <RecordingApiKeyNotice provider={provider()} agentId={props.options.agentId} />
          </ChatLazyBoundary>
        )}
      </Show>
      <Show
        when={props.state().isStandaloneToolMessage && props.state().assistantViewBlocks.length > 0}
      >
        <AssistantViews {...props} />
      </Show>
      <Show when={props.state().reasoningMarkdown}>
        <MessageReasoning
          state={props.state}
          options={props.options}
          messageKey={props.messageKey}
        />
      </Show>
      <Show
        when={
          !props.state().isStandaloneToolMessage && props.state().assistantViewBlocks.length > 0
        }
      >
        <AssistantViews {...props} />
      </Show>
      <Show when={props.state().normalizedRole === "user"} fallback={<MessageText {...props} />}>
        <Show when={hasText() || props.options.avatar}>
          <SubmittedAppContext message={props.state().message} />
          <div class="chat-message-avatar-anchor">
            <MessageText {...props} />
            <MessageAvatar render={props.options.avatar} />
          </div>
        </Show>
      </Show>
      <For each={props.state().inlineViewBlocks} keyed={(block) => block.toolCallId}>
        {(block) => (
          <ChatLazyBoundary>
            <PluginInlineView
              block={block()}
              sessionKey={props.options.sessionKey ?? ""}
              agentId={props.options.agentId}
              presented={props.options.mediaReadAllowed !== false && props.options.presented}
            />
          </ChatLazyBoundary>
        )}
      </For>
      <Show when={props.state().hasToolCards || props.state().failedToolCard}>
        <BubbleToolCards {...props} />
      </Show>
      <Show
        when={
          !props.state().hasToolCards &&
          asNullableRecord(asNullableRecord(props.state().message)?.["__openclaw"])
            ?.catalogTruncated === true
        }
      >
        <p role="status">{t("chat.catalogOutputTruncated")}</p>
      </Show>
    </>
  );
}
