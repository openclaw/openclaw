import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { messageSubagentCompletions } from "../../../../../src/shared/subagent-completion.js";
import { PersonName } from "../../../components/person-activity-link-solid.tsx";
import { personActivityLink } from "../../../components/person-activity-link.ts";
import type { MessageGroup as MessageGroupData } from "../../../lib/chat/chat-types.ts";
import { messageClientSourcesLabel } from "../../../lib/chat/message-client-source.ts";
import { normalizeRoleForGrouping } from "../../../lib/chat/message-normalizer.ts";
import { extractChatSourcePreviews } from "../../../lib/chat/source-previews.ts";
import { participantPalette } from "../../../lib/reactive/participant-palette.ts";
import { createMediaQuerySource } from "../../../lib/reactive/platform.ts";
import { ChatAvatar, ForwardedAvatar } from "../chat-avatar.ts";
import { readHandoffDisplay } from "../chat-sessions-yield.ts";
import { listResumedHandoffSessions } from "../chat-subagent-wait.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import {
  hasForwardedSource,
  isInterSessionMessage,
  isSessionActivityGroup,
  readInterSessionSummary,
} from "../chat-turn-boundary.ts";
import { isActivityMessageGroup } from "../chat-turn-presentation.ts";
import { ChatAuthorAvatar } from "./chat-author-avatar.ts";
import { ForwardedAttribution } from "./chat-forwarded-attribution.tsx";
import { ChatHandoffResume } from "./chat-handoff-sessions.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { ActivityGroupContent } from "./chat-message-activity-view.tsx";
import type { GroupedMessageOptions } from "./chat-message-bubble-options.ts";
import { GroupedMessage } from "./chat-message-bubble-view.tsx";
import { RewindButton } from "./chat-message-confirmation-view.tsx";
import {
  type GroupMessage,
  type MessageGroupFrame,
  prepareGroupMessage,
  prepareMessageGroupFrame,
} from "./chat-message-group-frame.ts";
import {
  resolveFileLinkOwnerOptions,
  type NativeMessageGroupOptions,
} from "./chat-message-group-options.ts";
import {
  FULL_MESSAGE_RETRY_REVISION_LIMIT,
  hasMessageActionButtons,
  MessageActions,
  ReplyButton,
} from "./chat-message-markdown-view.tsx";
import type { MessageActionDetails } from "./chat-message-markdown.types.ts";
import { GroupMessageReactions } from "./chat-message-reaction-chips-view.tsx";
import { messageReactionOptions } from "./chat-message-reaction-model.ts";
import { ChatSendStatus, ChatSteerNow, ChatSteerRow } from "./chat-message-send-status-view.tsx";
import { StreamGroupParts } from "./chat-message-stream-view.tsx";
import type { AssistantMessageDisclosure } from "./chat-message-text-view.tsx";
import { MessageMeta } from "./chat-message-timestamp-view.tsx";
import {
  NO_REPLY_LINE,
  resolveGroupReplyLine,
  resolveMessageReplyLine,
} from "./chat-reply-attribution.ts";
import { ReplyLineView, ReplyLineConnector } from "./chat-reply-attribution.tsx";
import type { ReplyConnectorElements } from "./chat-reply-connector.tsx";
import { ChatSessionActivity } from "./chat-session-activity.solid.tsx";
import { ChatSourceStrip } from "./chat-source-strip.tsx";
import { ChatSubagentCompletion } from "./chat-subagent-completion.tsx";

export type { NativeMessageGroupOptions } from "./chat-message-group-options.ts";

function MessageActionsRow(props: {
  messageKey?: string;
  details: MessageActionDetails | null | undefined;
  options: NativeMessageGroupOptions;
  class?: string;
  timestamp?: number;
  reactions?: JSX.Element;
}) {
  let owner: HTMLDivElement | undefined;
  return (
    <div
      ref={(element) => (owner = element)}
      class={props.class ?? "chat-group-footer-actions"}
      data-message-actions-for={props.messageKey}
    >
      {props.reactions}
      <MessageActions
        details={props.details}
        options={props.options}
        actionOwner={() => owner}
        messageKey={props.messageKey}
      />
      <Show when={props.timestamp !== undefined}>
        <MessageMeta timestamp={props.timestamp!} meta={null} />
      </Show>
    </div>
  );
}

function RowReactions(props: {
  frame: MessageGroupFrame;
  details: MessageActionDetails | null | undefined;
}) {
  return (
    <Show when={props.frame.rowReactions}>
      <GroupMessageReactions
        group={props.frame.group}
        actionDetails={props.details}
        options={props.frame.options}
      />
    </Show>
  );
}

function PreparedMessage(props: {
  group: MessageGroupData;
  item: GroupMessage;
  index: number;
  options: NativeMessageGroupOptions & Pick<GroupedMessageOptions, "replyLine">;
  prepared?: ReturnType<typeof prepareGroupMessage>;
  completionDelay?: number;
  bubbleReactions?: boolean;
}) {
  const prepared = createMemo(
    () => props.prepared ?? prepareGroupMessage(props.group, props.item, props.options),
  );
  const isStreaming = () =>
    props.group.isStreaming && props.index === props.group.messages.length - 1;
  const options = createMemo(() => {
    const { actions: actionDetails, pendingDelivery } = prepared();
    let assistantMessageDisclosure: AssistantMessageDisclosure | undefined;
    const fullMessage = actionDetails?.fullMessage;
    if (fullMessage) {
      const { messageId, state: expansion } = fullMessage;
      const retriesExhausted =
        expansion?.status === "error" && expansion.revision >= FULL_MESSAGE_RETRY_REVISION_LIMIT;
      assistantMessageDisclosure = {
        expanded: expansion?.status === "loaded",
        ...(expansion?.status === "loaded"
          ? { markdown: actionDetails?.markdown, message: expansion.message }
          : {}),
        ...(retriesExhausted
          ? {
              onRetryFullMessage: () => props.options.onToggleAssistantMessageExpanded?.(messageId),
            }
          : {}),
      };
    }
    const entryId = persistedMessageEntryId(props.item.message) ?? undefined;
    return {
      ...resolveFileLinkOwnerOptions(props.group, props.options, entryId),
      firstBubbleKey:
        props.options.firstBubbleKey !== undefined
          ? props.options.firstBubbleKey
          : (props.group.messages.find((message) => message.hasVisibleContent)?.key ?? null),
      isStreaming: isStreaming(),
      pendingDelivery,
      entryId,
      showToolCalls: props.options.showToolCalls ?? true,
      assistantMessageDisclosure,
      messageActions: actionDetails,
    };
  });
  const resumed = createMemo(() => {
    const handoff = readHandoffDisplay(props.item.message);
    const resumedAt = handoff?.resumedAt;
    return handoff && resumedAt !== undefined ? { ...handoff, resumedAt } : undefined;
  });
  return (
    <>
      <Show
        when={messageSubagentCompletions(props.item.message).length > 0}
        fallback={
          <GroupedMessage
            preparation={prepared().source}
            messageKey={props.item.key}
            options={options()}
            onOpenSidebar={props.options.onOpenSidebar}
            reactions={
              <Show when={props.bubbleReactions !== false}>
                <GroupMessageReactions
                  group={props.group}
                  actionDetails={prepared().actions}
                  isStreaming={isStreaming()}
                  options={props.options}
                />
              </Show>
            }
          />
        }
      >
        <ChatSubagentCompletion
          completions={messageSubagentCompletions(props.item.message)}
          elapsed={props.completionDelay}
          onOpenSession={
            props.options.subagents?.onOpenSession ?? props.options.subagents?.onOpenSubagent
          }
        />
      </Show>
      <Show when={resumed()}>
        {(handoff) => (
          <ChatHandoffResume
            handoff={handoff()}
            links={props.options.handoffSessionLinks}
            sessions={
              props.options.sessionKey && props.options.subagents
                ? listResumedHandoffSessions(
                    props.options.sessionKey,
                    props.options.subagents,
                    handoff(),
                  )
                : []
            }
          />
        )}
      </Show>
    </>
  );
}

export function ActivityGroup(props: {
  groups: readonly MessageGroupData[];
  options: NativeMessageGroupOptions;
  presentation: "standalone" | "continuation";
}) {
  return (
    <ChatLazyBoundary>
      <ActivityGroupContent
        {...props}
        renderEntries={(overrides, groups) => (
          <For each={groups()} keyed={(group) => group.key}>
            {(group) => (
              <For each={group().messages} keyed={(item) => item.key}>
                {(item, index) => (
                  <PreparedMessage
                    group={group()}
                    item={item()}
                    index={index()}
                    options={{ ...props.options, toolCardOverrides: overrides() }}
                  />
                )}
              </For>
            )}
          </For>
        )}
      />
    </ChatLazyBoundary>
  );
}

export function MessageGroupContent(props: {
  group: MessageGroupData;
  options: NativeMessageGroupOptions;
  footerReactionMessageKey?: string;
  completionDelay?: { key: string; elapsed: number };
}) {
  const options = createMemo(() => resolveFileLinkOwnerOptions(props.group, props.options));
  return (
    <Show
      when={!isActivityMessageGroup(props.group, options().bubbleMode)}
      fallback={
        <ActivityGroup groups={[props.group]} options={options()} presentation="continuation" />
      }
    >
      <For each={props.group.messages} keyed={(item) => item.key}>
        {(item, index) => (
          <PreparedMessage
            group={props.group}
            item={item()}
            index={index()}
            options={{ ...options(), isForwarded: hasForwardedSource(props.group) }}
            completionDelay={
              props.completionDelay?.key === item().key ? props.completionDelay.elapsed : undefined
            }
            bubbleReactions={props.footerReactionMessageKey !== item().key}
          />
        )}
      </For>
    </Show>
  );
}

function GroupAvatar(props: {
  frame: MessageGroupFrame;
  elementRef?: (element: HTMLElement) => void;
}) {
  const frame = () => props.frame;
  const options = () => frame().options;
  const agentSenderId = () => {
    const identity = frame().group.sender?.identity;
    return identity?.type === "agent" ? identity.id : undefined;
  };
  return (
    <Show when={frame().hasAvatar}>
      <Show
        when={frame().isForwarded || agentSenderId()}
        fallback={
          <ChatAvatar
            elementRef={props.elementRef}
            mediaReadAllowed={options().mediaReadAllowed}
            role={frame().group.role}
            assistant={{
              agentId: options().agentId,
              name: frame().assistantName,
              avatar: options().assistantAvatar ?? null,
              textAvatar: options().assistantTextAvatar,
            }}
            user={
              frame().isOwnGroup
                ? { name: options().userName ?? null, avatar: options().userAvatar ?? null }
                : undefined
            }
            sender={frame().group.sender}
            channelAvatar={options().channelAvatar}
          />
        }
      >
        <ForwardedAvatar
          agentId={frame().group.senderSession?.agentId ?? agentSenderId()}
          options={options()}
          elementRef={props.elementRef}
        />
      </Show>
    </Show>
  );
}

function SenderIdentity(props: { frame: MessageGroupFrame }) {
  const frame = () => props.frame;
  const activityLink = createMemo(() => {
    const current = frame();
    const identity = current.group.sender?.identity;
    return current.isPeerGroup && identity?.type === "profile"
      ? personActivityLink(identity.id, current.options.personActivity, current.who)
      : null;
  });
  return (
    <>
      <Show when={frame().showSenderName}>
        <PersonName label={frame().who} link={activityLink()} class="chat-sender-name" />
      </Show>
      <Show when={frame().suggestedByLabel}>
        <span class="chat-message-source">{frame().suggestedByLabel}</span>
      </Show>
      <Show when={frame().visibleSources?.length}>
        <span class="chat-message-source">
          {messageClientSourcesLabel(frame().visibleSources!)}
        </span>
      </Show>
    </>
  );
}

function UserFooterActions(props: { frame: MessageGroupFrame }) {
  let owner: HTMLDivElement | undefined;
  const frame = () => props.frame;
  const options = () => frame().options;
  return (
    <Show when={frame().hasUserFooterActions}>
      <div
        class="chat-group-footer-actions"
        ref={(element) => {
          owner = element;
        }}
        data-message-actions-for={frame().footerActionMessageKey}
      >
        <Show when={Boolean(frame().footerActionDetails?.replyTarget && options().onReply)}>
          <ReplyButton
            target={frame().footerActionDetails!.replyTarget!}
            onReply={options().onReply!}
          />
        </Show>
        <Show when={options().onRewind && !options().rewindDisabled}>
          <RewindButton onRewind={options().onRewind!} />
        </Show>
        <MessageActions
          details={frame().footerActionDetails}
          options={{
            ...messageReactionOptions(frame().group, options()),
            sessionKey: options().sessionKey,
            agentId: options().agentId,
          }}
          actionOwner={() => owner}
          messageKey={frame().footerActionMessageKey}
        />
      </div>
    </Show>
  );
}

function FramedMessage(props: { frame: MessageGroupFrame; item: GroupMessage; index: number }) {
  const replyElements: ReplyConnectorElements = {};
  const frame = () => props.frame;
  const prepared = () => frame().preparedMessages[props.index]!;
  const line = createMemo(() =>
    frame().normalizedRole === "assistant"
      ? NO_REPLY_LINE
      : resolveMessageReplyLine(
          prepared().source.normalizedMessage,
          frame().options.resolveReplyPreview,
          frame().options.userId,
          frame().isPeerGroup || frame().group.replyShared,
        ),
  );
  const peerHoldsRow = () => frame().isPeerGroup && line().state !== "hidden";
  const avatar = () => <GroupAvatar frame={props.frame} />;
  const options = createMemo(() => ({
    ...frame().options,
    isForwarded: frame().forwardedSource,
    replyLine: frame().isPeerGroup ? undefined : line(),
    avatar:
      !peerHoldsRow() &&
      frame().inlineUserAvatar &&
      (frame().isPeerGroup || props.index === frame().lastMessageIndex) &&
      frame().hasAvatar
        ? avatar
        : undefined,
  }));
  const earlier = () => props.index < frame().lastMessageIndex;
  const earlierSteer = () => earlier() && prepared().pendingSteer;
  const showActions = () =>
    !earlierSteer() &&
    prepared().ownsActions &&
    (hasMessageActionButtons(prepared().actions, frame().options) ||
      Boolean(prepared().actions?.reactionMessageId && frame().options.onReact)) &&
    props.index < frame().lastMessageIndex &&
    !frame().isTurnBlock;
  const bubbleReactions = () =>
    !frame().rowReactions || (props.index < frame().lastMessageIndex && !showActions());
  return (
    <>
      {}
      <Show
        when={peerHoldsRow()}
        fallback={
          <>
            {frame().isPeerGroup ? (
              <ReplyLineView line={line()} actions={frame().options} />
            ) : undefined}
            <PreparedMessage
              group={frame().group}
              item={props.item}
              index={props.index}
              options={options()}
              prepared={prepared()}
              bubbleReactions={bubbleReactions()}
            />
          </>
        }
      >
        <div ref={(element) => (replyElements.group = element)} class="chat-message--reply">
          <ReplyLineView line={line()} actions={frame().options} elements={replyElements} />
          <PreparedMessage
            group={frame().group}
            item={props.item}
            index={props.index}
            options={options()}
            prepared={prepared()}
            bubbleReactions={bubbleReactions()}
          />
          <GroupAvatar
            frame={props.frame}
            elementRef={(element) => (replyElements.avatar = element)}
          />
          <ReplyLineConnector line={line()} avatar={frame().hasAvatar} elements={replyElements} />
        </div>
      </Show>
      <Show when={showActions()}>
        {(_actions) => {
          const media = createMediaQuerySource(
            "(max-width: 768px), (max-width: 932px) and (max-height: 500px) and (orientation: landscape)",
          );
          const [mobile, setMobile] = createSignal(media.read());
          onSettled(() => media.subscribe(setMobile));
          return (
            <Show
              when={mobile()}
              fallback={
                <MessageActionsRow
                  messageKey={props.item.key}
                  details={prepared().actions}
                  options={frame().options}
                  class="chat-message-actions-row"
                  reactions={<RowReactions frame={frame()} details={prepared().actions} />}
                  timestamp={
                    frame().normalizedRole === "user"
                      ? prepared().source.normalizedMessage.timestamp
                      : undefined
                  }
                />
              }
            >
              <div class="chat-group-footer chat-message-footer">
                <RowReactions frame={frame()} details={prepared().actions} />
                <div class="chat-group-footer__meta">
                  <SenderIdentity frame={props.frame} />
                  <MessageMeta
                    timestamp={prepared().source.normalizedMessage.timestamp}
                    meta={null}
                  />
                </div>
                <MessageActionsRow
                  messageKey={props.item.key}
                  details={prepared().actions}
                  options={frame().options}
                />
              </div>
            </Show>
          );
        }}
      </Show>
      <ChatSteerRow
        steering={earlier() && prepared().steering}
        input={earlier() ? prepared().pendingSteer : undefined}
        onSend={options().onSteerNow}
      />
    </>
  );
}

function FramedMessages(props: { frame: MessageGroupFrame }) {
  return (
    <For each={props.frame.group.messages} keyed={(item) => item.key}>
      {(item, index) => <FramedMessage frame={props.frame} item={item()} index={index()} />}
    </For>
  );
}

function FramedMessageGroup(props: {
  group: MessageGroupData;
  options: NativeMessageGroupOptions;
}) {
  const replyElements: ReplyConnectorElements = {};
  const frame = createMemo(() => prepareMessageGroupFrame(props.group, props.options));
  const options = () => frame().options;
  const steerNow = () => (
    <ChatSteerNow
      steering={frame().steering}
      input={frame().pendingSteer}
      onSend={options().onSteerNow}
    />
  );
  return (
    <div
      ref={(element) => (replyElements.group = element)}
      class={frame().className}
      style={
        frame().normalizedRole === "user" || frame().isForwarded
          ? (participantPalette.read()?.style(frame().senderHue) ?? "")
          : ""
      }
      data-chat-row-key={props.group.key}
      data-chat-streaming={props.group.isStreaming ? "true" : undefined}
      data-file-session-key={frame().sessionKey}
    >
      <Show when={!frame().inlineUserAvatar}>
        <GroupAvatar frame={frame()} elementRef={(element) => (replyElements.avatar = element)} />
      </Show>
      <div ref={(element) => (replyElements.messages = element)} class="chat-group-messages">
        <Show when={frame().forwardedSource}>
          <ForwardedAttribution group={props.group} options={options()} />
        </Show>
        <ReplyLineView line={frame().replyLine} actions={options()} elements={replyElements} />
        <Show
          when={options().frameContent !== undefined}
          fallback={<FramedMessages frame={frame()} />}
        >
          {options().frameContent}
        </Show>
        <Show when={Boolean(options().activeContinuation)}>
          <StreamGroupParts
            parts={options().activeContinuation!.parts}
            options={options().activeContinuation!.options}
            presentation="continuation"
          />
        </Show>
      </div>
      <Show when={!frame().isTurnBlock && options().frameFooter !== false}>
        <Show
          when={!props.group.isStreaming}
          fallback={<div class="chat-group-footer" aria-hidden="true" />}
        >
          <div
            class={[
              "chat-group-footer",
              {
                "chat-group-footer--persistent-identity":
                  frame().normalizedRole === "user" &&
                  Boolean(
                    frame().visibleSources?.length ||
                    frame().suggestedByLabel ||
                    frame().isPeerGroup ||
                    (frame().showSenderName && frame().avatarPlacement !== "footer"),
                  ),
                "chat-group-footer--send-status": Boolean(
                  frame().steering || (frame().pendingSteer?.sendNow && options().onSteerNow),
                ),
              },
            ]}
          >
            <RowReactions frame={frame()} details={frame().footerActionDetails} />
            <Show
              when={!options().activeContinuation && !frame().pendingSteer}
              fallback={
                <Show when={frame().steering || frame().pendingSteer}>
                  <div class="chat-group-footer__meta">{steerNow()}</div>
                </Show>
              }
            >
              <Show when={!frame().isPeerGroup}>
                <UserFooterActions frame={frame()} />
              </Show>
              <div class="chat-group-footer__meta">
                {frame().normalizedRole === "user" &&
                frame().showAvatar &&
                frame().avatarPlacement === "footer" ? (
                  <ChatAuthorAvatar
                    sender={props.group.sender}
                    channelAvatar={options().channelAvatar}
                    mediaReadAllowed={options().mediaReadAllowed}
                  />
                ) : undefined}
                <SenderIdentity frame={frame()} />
                {steerNow()}
                <Show
                  when={frame().sendStatus?.id}
                  keyed
                  fallback={
                    <Show when={!frame().steering}>
                      <MessageMeta
                        timestamp={frame().footerTimestamp}
                        meta={frame().meta}
                        durationMs={frame().turnDurationMs}
                      />
                    </Show>
                  }
                >
                  {(_id) => (
                    <ChatSendStatus
                      status={frame().sendStatus}
                      steering={frame().steering}
                      actions={options()}
                    />
                  )}
                </Show>
              </div>
              <Show
                when={frame().isPeerGroup}
                fallback={
                  <Show when={frame().normalizedRole !== "user" && frame().footerActionDetails}>
                    <MessageActionsRow
                      messageKey={frame().footerActionMessageKey}
                      details={frame().footerActionDetails}
                      options={options()}
                    />
                  </Show>
                }
              >
                <UserFooterActions frame={frame()} />
              </Show>
            </Show>
          </div>
        </Show>
      </Show>
      <ReplyLineConnector
        line={frame().replyLine}
        avatar={frame().hasAvatar}
        elements={replyElements}
      />
    </div>
  );
}

function SessionActivityGroup(props: {
  group: MessageGroupData;
  options: NativeMessageGroupOptions;
}) {
  const options = createMemo(() => resolveFileLinkOwnerOptions(props.group, props.options));
  return (
    <ChatSessionActivity
      group={props.group}
      options={options()}
      renderEntry={(item, index) => {
        const prepared = createMemo(() => prepareGroupMessage(props.group, item(), options()));
        const sources = createMemo(() =>
          props.group.runId && props.group.runGroups && item() === props.group.messages.at(-1)
            ? extractChatSourcePreviews({
                groups: [...props.group.runGroups, props.group],
                answer: item().message,
                runId: props.group.runId,
                basePath: options().basePath,
                sessionPublicOrigin: options().sessionPublicOrigin,
              })
            : [],
        );
        let actionOwner: HTMLDivElement | undefined;
        return {
          actionsRef: (element: HTMLDivElement) => {
            actionOwner = element;
          },
          content: (
            <>
              <PreparedMessage
                group={props.group}
                item={item()}
                index={index()}
                prepared={prepared()}
                options={{
                  ...options(),
                  isForwarded: true,
                  onToggleUserMessageExpanded:
                    (props.group.recipientSession || isInterSessionMessage(item().message)) &&
                    !readInterSessionSummary(item().message) &&
                    !options().searchResult
                      ? options().onToggleUserMessageExpanded
                      : undefined,
                  forwardedDescription: readInterSessionSummary(item().message)
                    ? {
                        text: readInterSessionSummary(item().message)!,
                        disclosureId: "session-activity:" + item().key,
                      }
                    : undefined,
                  replyLine: resolveGroupReplyLine(
                    { ...props.group, messages: [item()] },
                    options().resolveReplyPreview,
                  ),
                }}
              />
              <ChatSourceStrip sources={sources()} fetchFavicon={options().fetchLinkFavicon} />
            </>
          ),
          actions: (
            <MessageActions
              details={prepared().actions}
              options={options()}
              actionOwner={() => actionOwner}
              messageKey={item().key}
            />
          ),
        };
      }}
    />
  );
}

export function MessageGroup(props: {
  group: MessageGroupData;
  options: NativeMessageGroupOptions;
}) {
  const options = createMemo(() => resolveFileLinkOwnerOptions(props.group, props.options));
  return (
    <Show
      when={!props.group.recipientSession && !isSessionActivityGroup(props.group)}
      fallback={<SessionActivityGroup group={props.group} options={props.options} />}
    >
      <Show
        when={
          Boolean(props.group.compaction) ||
          normalizeRoleForGrouping(props.group.role) !== "tool" ||
          options().showToolCalls !== false
        }
      >
        <Show
          when={!isActivityMessageGroup(props.group, options().bubbleMode)}
          fallback={
            <ActivityGroup groups={[props.group]} options={options()} presentation="standalone" />
          }
        >
          <FramedMessageGroup group={props.group} options={props.options} />
        </Show>
      </Show>
    </Show>
  );
}
