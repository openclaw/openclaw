import { insert, type JSX } from "@solidjs/web";
import {
  createMemo,
  createEffect,
  createRoot,
  createSignal,
  For,
  getOwner,
  lazy,
  Match,
  merge,
  onSettled,
  runWithOwner,
  Show,
  Switch,
  untrack,
  type Accessor,
} from "solid-js";
import type { MessageGroup as MessageGroupData } from "../../../lib/chat/chat-types.ts";
import { extractText } from "../../../lib/chat/message-extract.ts";
import { extractToolCardsCached } from "../../../lib/chat/tool-cards.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import {
  agentRunFrameActiveStatusParts,
  chatItemGroups,
  type AgentRunFrameRenderItem,
} from "../chat-agent-run-grouping.ts";
import { agentRunFrameResumes, type PartResume } from "../chat-agent-run-resumes.ts";
import { rawMessageTimestamp } from "../chat-thread-items.ts";
import { hasForwardedSource } from "../chat-turn-boundary.ts";
import { ChatContinuationActivity } from "./chat-handoff-sessions.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { McpConnectCards } from "./chat-mcp-connect-card.tsx";
import {
  ActivityGroup,
  MessageGroup,
  MessageGroupContent,
  PreparedMessage,
  type NativeMessageGroupOptions,
} from "./chat-message-group-view.tsx";
import {
  prepareStreamMessage,
  StreamGroup,
  StreamPartView,
  type StreamGroupOptions,
  type StreamGroupPart,
} from "./chat-message-stream-view.tsx";
import { NO_REPLY_LINE, resolveGroupReplyLine } from "./chat-reply-attribution.ts";
import { transcriptArraysEqual } from "./chat-transcript-memo.ts";
import { WorkGroupSummary } from "./chat-work-group-summary.tsx";
import "../../../styles/chat/source-previews.css";

const ChatSourcePreviews = lazy(() => import("./chat-source-previews.tsx"), {
  export: "AnswerSourcePreviews",
});

type AgentRunFrameOptions = {
  basePath?: string;
  sessionPublicOrigin?: string;
  streamOptions: StreamGroupOptions;
  renderGroupOptions: (group: MessageGroupData) => NativeMessageGroupOptions;
  partDependencies: (part: BodyPart) => readonly unknown[];
  isWorkExpanded: (key: string) => boolean;
  onToggleWork: (key: string, expanded: boolean) => void;
};
type FrameProps = { frame: AgentRunFrameRenderItem; options: AgentRunFrameOptions };
type BodyPart =
  | Exclude<AgentRunFrameRenderItem["parts"][number], { kind: "stream-run" }>
  | StreamGroupPart;
type StreamBubble = { key: string; text: string };
type PartInput = {
  part: BodyPart;
  options: AgentRunFrameOptions;
  resume?: PartResume;
  messageIndex?: number;
  bubble?: StreamBubble;
};
type PartRange = {
  bubble?: StreamBubble;
  dependencies: readonly unknown[];
  start: Comment;
  end: Comment;
  write: (input: PartInput) => void;
  dispose: () => void;
};

type FrameBodyProps = {
  parts: readonly BodyPart[];
  options: AgentRunFrameOptions;
  resumes: ReadonlyMap<string, PartResume>;
  children: (input: Accessor<PartInput>) => JSX.Element;
};

function FrameBody(props: FrameBodyProps & { completedFragment: boolean }): JSX.Element {
  return (
    <Show when={props.completedFragment} fallback={<RetainedFrameBody {...props} />}>
      <div class="chat-agent-run-body" style={{ display: "contents" }}>
        <For
          each={props.parts}
          keyed={(part) => (props.parts.length === 1 ? part.kind : `${part.kind}:${part.key}`)}
        >
          {(part) =>
            props.children(() => {
              const value = part();
              return {
                part: value,
                options: props.options,
                resume: props.resumes.get(`${value.kind}:${value.key}`),
              };
            })
          }
        </For>
      </div>
    </Show>
  );
}

type FrameSlot = { key: string; part: BodyPart; messageIndex?: number };

function frameSlots(part: BodyPart): FrameSlot[] {
  if (
    part.kind === "group" &&
    part.role === "assistant" &&
    !part.recipientSession &&
    !hasForwardedSource(part)
  ) {
    return part.messages.map((message, messageIndex) => ({
      key: `message:${message.key}`,
      part,
      messageIndex,
    }));
  }
  return [{ key: `${part.kind}:${part.key}`, part }];
}

function RetainedFrameBody(props: FrameBodyProps): JSX.Element {
  const owner = getOwner();
  const parent = document.createElement("div");
  parent.className = "chat-agent-run-body";
  parent.style.display = "contents";
  const anchor = document.createComment("frame-body");
  parent.append(anchor);
  const ranges = new Map<string, PartRange>();
  const retire = (range: PartRange) => {
    range.dispose();
    const after = range.end.nextSibling;
    for (let node: Node | null = range.start; node && node !== after;) {
      const following: Node | null = node.nextSibling;
      node.parentNode?.removeChild(node);
      node = following;
    }
  };
  onSettled(() => {
    return () => {
      for (const range of ranges.values()) {
        retire(range);
      }
      ranges.clear();
    };
  });
  const update = ({
    parts,
    options,
    resumes,
    render,
  }: {
    parts: readonly BodyPart[];
    options: AgentRunFrameOptions;
    resumes: ReadonlyMap<string, PartResume>;
    render: typeof props.children;
  }) => {
    const slots = parts.flatMap(frameSlots);
    const nextParts = new Map(slots.map(({ key, part }) => [key, part]));
    const retiring = new Map<string, string | null>();
    const continuing = new Map<string, string | null>();
    for (const [key, range] of ranges) {
      const text = range.bubble?.text.trim();
      if (!text || !key.startsWith("stream:")) {
        continue;
      }
      const next = nextParts.get(key);
      if (next && (next.kind !== "stream" || !next.isStreaming || next.text.trim() === text)) {
        continue;
      }
      const sources = next ? continuing : retiring;
      sources.set(text, sources.has(text) ? null : key);
    }
    if (retiring.size || continuing.size) {
      const transfers = new Map<string, string | null>();
      for (const { key, part, messageIndex } of slots) {
        if (ranges.has(key)) {
          continue;
        }
        const text =
          part.kind === "stream" && !part.isStreaming
            ? part.text.trim()
            : part.kind === "group" && messageIndex !== undefined
              ? extractText(part.messages[messageIndex]?.message)?.trim()
              : undefined;
        if (text) {
          const from = retiring.has(text) ? retiring.get(text) : continuing.get(text);
          if (from) {
            transfers.set(from, transfers.has(from) ? null : key);
          }
        }
      }
      for (const [from, to] of transfers) {
        if (to) {
          ranges.set(to, ranges.get(from)!);
          ranges.delete(from);
        }
      }
    }
    for (const [key, range] of ranges) {
      if (!nextParts.has(key)) {
        retire(range);
        ranges.delete(key);
      }
    }
    let insertionPoint = parent.firstChild;
    const ordered = slots.map(({ key, part: value, messageIndex }) => {
      const resume = messageIndex ? undefined : resumes.get(`${value.kind}:${value.key}`);
      const item =
        value.kind === "group" && messageIndex !== undefined
          ? value.messages[messageIndex]
          : undefined;
      const dependencies = [
        ...options.partDependencies(
          value.kind === "group" && item ? { ...value, messages: [item] } : value,
        ),
        messageIndex,
        value.kind === "group" && value.isStreaming && value.messages.at(-1) === item,
        resume?.source,
        resume?.elapsed,
        resume?.receipt?.key,
      ];
      const input = { part: value, options, resume, messageIndex };
      const existing = ranges.get(key);
      if (existing) {
        if (!transcriptArraysEqual(existing.dependencies, dependencies)) {
          existing.dependencies = dependencies;
          existing.write({ ...input, bubble: existing.bubble });
        }
        insertionPoint = existing.end.nextSibling;
        return existing;
      }
      const start = document.createComment("frame-part");
      const end = document.createComment("/frame-part");
      parent.insertBefore(start, insertionPoint);
      parent.insertBefore(end, insertionPoint);
      const range = runWithOwner(owner, () =>
        createRoot((dispose): PartRange => {
          const bubble: StreamBubble | undefined =
            value.kind === "stream" ? { key: value.key, text: value.text } : undefined;
          const [readInput, write] = createSignal<PartInput>(
            { ...input, bubble },
            { ownedWrite: true },
          );
          insert(parent, render(readInput), end);
          return { bubble, dependencies, start, end, write, dispose };
        }),
      );
      ranges.set(key, range);
      return range;
    });
    let reference: Node = anchor;
    for (const range of ordered.toReversed()) {
      if (range.end.nextSibling !== reference) {
        const after = range.end.nextSibling;
        for (let node: Node | null = range.start; node && node !== after;) {
          const following: Node | null = node.nextSibling;
          if (parent.isConnected && typeof parent.moveBefore === "function") {
            parent.moveBefore(node, reference);
          } else {
            parent.insertBefore(node, reference);
          }
          node = following;
        }
      }
      reference = range.start;
    }
  };
  const input = () => ({
    parts: props.parts,
    options: props.options,
    resumes: props.resumes,
    render: props.children,
  });
  update(untrack(input));
  createEffect(input, update);
  return parent;
}

function prepareFrame(frame: AgentRunFrameRenderItem, opts: AgentRunFrameOptions) {
  const fragment = frame.fragment;
  const source = fragment?.source ?? frame;
  const groups = chatItemGroups(fragment?.first || fragment?.last ? source : frame);
  const firstAssistant =
    fragment?.firstAssistant ?? groups.find((group) => group.role === "assistant");
  const sourceActionOwner = source.outcome.kind === "completed" ? source.outcome.actionOwner : null;
  const actionOwner = !fragment || fragment.last ? sourceActionOwner : null;
  const representative = fragment?.representative ?? firstAssistant ?? groups[0];
  const streamStarts = frame.parts.flatMap((part) =>
    part.kind === "stream-run" ? part.parts.map((streamPart) => streamPart.startedAt) : [],
  );
  const streamRun = frame.parts.find((part) => part.kind === "stream-run");
  const shell: MessageGroupData = {
    key: frame.key,
    kind: "group",
    role: "assistant",
    senderLabel: firstAssistant?.senderLabel,
    replyToSender: firstAssistant?.replyToSender ?? streamRun?.replyToSender,
    replyToMessage: firstAssistant?.replyToMessage ?? streamRun?.replyToMessage,
    replyPreviousMessageId:
      firstAssistant?.replyPreviousMessageId ?? streamRun?.replyPreviousMessageId,
    replyShared: firstAssistant?.replyShared,
    replyTurnSource: firstAssistant?.replyTurnSource,
    replyCurrentSource: firstAssistant?.replyCurrentSource,
    messages:
      fragment && !fragment.first && !fragment.last
        ? (groups[0]?.messages ?? [])
        : (representative?.messages ?? []),
    visibleContent: representative?.visibleContent ?? "none",
    timestamp:
      (actionOwner ? rawMessageTimestamp(actionOwner.message) : null) ??
      Math.min(...groups.map((group) => group.timestamp), ...streamStarts, Date.now()),
    isStreaming: frame.outcome.kind === "active",
    runId: frame.runId,
  };
  const viewer = opts.renderGroupOptions(shell);
  const frameReplyLine =
    fragment && !fragment.first
      ? NO_REPLY_LINE
      : resolveGroupReplyLine(
          {
            ...((sourceActionOwner &&
              groups.find((group) => group.messages.includes(sourceActionOwner))) ||
              shell),
            replyPreviousMessageId: shell.replyPreviousMessageId,
          },
          viewer.resolveReplyPreview,
          groups.flatMap((group) => group.messages),
          viewer,
        );
  const bodyParts = frame.parts.flatMap<BodyPart>((part) =>
    part.kind === "stream-run" ? part.parts : [part],
  );
  const firstBubbleKey = fragment
    ? fragment.firstBubbleKey
    : (bodyParts
        .flatMap((part) =>
          part.kind === "stream"
            ? part.text.trim()
              ? [part.key]
              : []
            : part.kind === "group" && part.role !== "tool"
              ? part.messages
                  .filter((message) => message.hasVisibleContent)
                  .map((message) => message.key)
              : [],
        )
        .at(0) ?? null);
  const replyGroups = source.detachedGroups ? [...source.detachedGroups, ...groups] : groups;
  const hasWebSources =
    actionOwner &&
    replyGroups.some((group) =>
      group.messages.some(
        ({ message }) =>
          message !== actionOwner.message &&
          extractToolCardsCached(message).some(
            (card) => card.name === "web_search" || card.name === "web_fetch",
          ),
      ),
    );
  return {
    shell,
    actionOwner,
    frameReplyLine,
    bodyParts,
    firstBubbleKey,
    hasWebSources,
    replyGroups,
    resumes: agentRunFrameResumes(source),
  };
}

function FrameOutcome(props: FrameProps & { state: ReturnType<typeof prepareFrame> }) {
  const last = () => props.frame.fragment?.last ?? true;
  return (
    <>
      <Show when={props.frame.outcome.kind !== "active" && last()}>
        <McpConnectCards groups={props.state.replyGroups} />
      </Show>
      <Show when={props.state.hasWebSources}>
        <ChatLazyBoundary>
          <ChatSourcePreviews
            groups={props.state.replyGroups}
            answer={props.state.actionOwner?.message}
            runId={props.frame.runId}
            basePath={props.options.basePath}
            sessionPublicOrigin={props.options.sessionPublicOrigin}
            fetchFavicon={props.options.streamOptions.fetchLinkFavicon}
          />
        </ChatLazyBoundary>
      </Show>
      <Show when={props.frame.outcome.kind === "interrupted" && last()}>
        <div class="chat-tasks-status chat-turn-recap chat-turn-recap--continuation" role="status">
          {t("chat.composer.runInterrupted")}
        </div>
      </Show>
    </>
  );
}

function PeerReplyFrame(props: FrameProps & { reply: MessageGroupData }) {
  const state = createMemo(() => prepareFrame(props.frame, props.options));
  const replyOptions = createMemo(() => props.options.renderGroupOptions(props.reply));
  const work = createMemo<AgentRunFrameRenderItem>(() => {
    const { outcome } = props.frame;
    return {
      ...props.frame,
      parts: props.frame.parts.slice(0, -1),
      outcome: outcome.kind === "completed" ? { kind: "completed", actionOwner: null } : outcome,
    };
  });
  const frameOutcome = <FrameOutcome frame={props.frame} options={props.options} state={state()} />;
  return (
    <>
      <Show when={!props.frame.peerReplyOnly && work().parts.length > 0}>
        <RunFrame frame={work()} options={props.options} continues />
      </Show>
      <MessageGroup
        group={props.reply}
        options={{ ...replyOptions(), frameOutcome, frameFooter: !props.frame.sendContinues }}
      />
    </>
  );
}

export function AgentRunFrame(props: FrameProps) {
  const statusParts = createMemo(() => agentRunFrameActiveStatusParts(props.frame));
  const peerReply = createMemo(() => {
    const part = props.frame.parts.at(-1);
    return part?.kind === "group" && part.recipientSession ? part : undefined;
  });
  return (
    <Show
      when={statusParts()}
      fallback={
        <Show
          when={peerReply()}
          fallback={<RunFrame frame={props.frame} options={props.options} />}
        >
          {(reply) => (
            <PeerReplyFrame frame={props.frame} options={props.options} reply={reply()} />
          )}
        </Show>
      }
    >
      {(parts) => <StreamGroup parts={parts()} options={props.options.streamOptions} />}
    </Show>
  );
}

function RunFrame(props: FrameProps & { continues?: boolean }) {
  const state = createMemo(() => prepareFrame(props.frame, props.options));
  const shellOptions = createMemo(() => props.options.renderGroupOptions(state().shell));
  const footerReactionMessageKey = createMemo(() =>
    shellOptions().bubbleMode ? undefined : state().actionOwner?.key,
  );
  const firstBubbleKey = createMemo(() => state().firstBubbleKey);
  const completedFragment = () => Boolean(props.frame.fragment && !props.frame.fragment.last);
  const frameContent = [
    <FrameBody
      parts={state().bodyParts}
      options={props.options}
      resumes={state().resumes}
      completedFragment={completedFragment()}
    >
      {(input) => {
        const part = () => input().part;
        const options = () => input().options;
        const streamOptions = merge(() => options().streamOptions, {
          get firstBubbleKey() {
            return firstBubbleKey();
          },
        });
        const standaloneResume = () => {
          const wake = input().resume;
          if (!wake || wake.receipt) {
            return undefined;
          }
          const kind = part().kind;
          const hasVisibleActivity =
            (kind === "activity-run" || kind === "work-group") &&
            shellOptions().showToolCalls !== false;
          return wake.source === "exec" && hasVisibleActivity ? undefined : wake;
        };
        const groupOptions = (group: MessageGroupData) => ({
          ...options().renderGroupOptions(group),
          firstBubbleKey: firstBubbleKey(),
        });
        const message = createMemo(() => {
          const value = part();
          const bubble = input().bubble;
          if (value.kind !== "stream") {
            const index = input().messageIndex;
            return value.kind === "group" && index !== undefined
              ? {
                  group: value,
                  item: value.messages[index]!,
                  index,
                  options: { ...groupOptions(value), markdownKey: bubble?.key },
                  prepared: undefined,
                }
              : undefined;
          }
          const { part: stream, source, actions } = prepareStreamMessage(value, streamOptions);
          if (bubble) {
            bubble.text = stream.text;
          }
          const item = { key: stream.key, message: source.message, hasVisibleContent: true };
          const group: MessageGroupData = {
            kind: "group",
            role: "assistant",
            key: stream.key,
            messages: [item],
            timestamp: stream.startedAt,
            isStreaming: stream.isStreaming,
            visibleContent: "text",
          };
          return {
            group,
            item,
            index: 0,
            options: {
              ...streamOptions,
              markdownKey: bubble?.key,
              showReasoning: Boolean(stream.thinking),
            },
            prepared: { item, source, actions, ownsActions: true, pendingSend: null },
          };
        });
        const streamPart = () => {
          const value = part();
          return value.kind === "reading-indicator" || value.kind === "question"
            ? value
            : undefined;
        };
        const workPart = () => {
          const value = part();
          return value.kind === "work-group" ? value : undefined;
        };
        const activityPart = () => {
          const value = part();
          return value.kind === "activity-run" ? value : undefined;
        };
        const messageGroup = () => {
          const value = part();
          return value.kind === "group" ? value : undefined;
        };
        return (
          <>
            <Show when={standaloneResume()}>
              {(display) => (
                <ChatContinuationActivity source={display().source} elapsed={display().elapsed} />
              )}
            </Show>
            <Switch>
              <Match when={message()}>
                {(current) => (
                  <PreparedMessage
                    group={current().group}
                    item={current().item}
                    index={current().index}
                    options={current().options}
                    prepared={current().prepared}
                    completionDelay={input().resume?.receipt?.elapsed}
                    bubbleReactions={
                      !current().prepared && footerReactionMessageKey() !== current().item.key
                    }
                  />
                )}
              </Match>
              <Match when={streamPart()}>
                {(stream) => (
                  <StreamPartView
                    part={stream()}
                    options={streamOptions}
                    presentation="standalone"
                  />
                )}
              </Match>
              <Match when={workPart()}>
                {(work) => (
                  <>
                    <WorkGroupSummary
                      item={work()}
                      options={{
                        expanded: options().isWorkExpanded(work().key),
                        bubbleMode: options().streamOptions.bubbleMode,
                        onToggle: () =>
                          options().onToggleWork(work().key, options().isWorkExpanded(work().key)),
                        presentation: "continuation",
                      }}
                    />
                    <Show when={!props.frame.fragment && options().isWorkExpanded(work().key)}>
                      <For each={work().groups} keyed={(group) => group.key}>
                        {(group) => (
                          <MessageGroupContent
                            group={group()}
                            options={groupOptions(group())}
                            footerReactionMessageKey={footerReactionMessageKey()}
                          />
                        )}
                      </For>
                    </Show>
                  </>
                )}
              </Match>
              <Match when={activityPart()}>
                {(activity) => {
                  const groups = () => activity().groups;
                  return (
                    <Show when={groups()[0]}>
                      {(first) => (
                        <ActivityGroup
                          groups={groups()}
                          options={options().renderGroupOptions(first())}
                          presentation="continuation"
                        />
                      )}
                    </Show>
                  );
                }}
              </Match>
              <Match when={messageGroup()}>
                {(group) => (
                  <MessageGroupContent
                    group={group()}
                    options={groupOptions(group())}
                    completionDelay={input().resume?.receipt}
                    footerReactionMessageKey={footerReactionMessageKey()}
                  />
                )}
              </Match>
            </Switch>
          </>
        );
      }}
    </FrameBody>,
    <Show when={!props.continues}>
      <FrameOutcome frame={props.frame} options={props.options} state={state()} />
    </Show>,
  ];
  return (
    <MessageGroup
      group={state().shell}
      options={{
        ...shellOptions(),
        frameContent,
        frameReplyLine: state().frameReplyLine,
        frameActionOwner: state().actionOwner,
        frameHeader: props.frame.continuesAfterSend ? false : props.frame.fragment?.first,
        frameFooter: props.continues ? false : props.frame.fragment?.last,
        frameGap: props.frame.fragment?.gap,
      }}
    />
  );
}
