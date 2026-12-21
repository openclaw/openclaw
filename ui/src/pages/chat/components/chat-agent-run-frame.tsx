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
import { messageSubagentCompletions } from "../../../../../src/shared/subagent-completion.js";
import type { MessageGroup as MessageGroupData } from "../../../lib/chat/chat-types.ts";
import { extractChatSourcePreviews } from "../../../lib/chat/source-previews.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { createLayoutMeasurement } from "../../../lib/reactive/layout-measurement.ts";
import {
  agentRunFrameActiveStatusParts,
  chatItemGroups,
  type AgentRunFrameRenderItem,
} from "../chat-agent-run-grouping.ts";
import { readHandoffDisplay } from "../chat-sessions-yield.ts";
import { rawMessageTimestamp } from "../chat-thread-items.ts";
import {
  readProjectedContinuation,
  type ProjectedContinuationSource,
} from "../chat-turn-boundary.ts";
import { ChatContinuationActivity } from "./chat-handoff-sessions.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { McpConnectCards } from "./chat-mcp-connect-card.tsx";
import {
  ActivityGroup,
  MessageGroup,
  MessageGroupContent,
  type NativeMessageGroupOptions,
} from "./chat-message-group-view.tsx";
import {
  createPauseIndicator,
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
  export: "ChatSourcePreviews",
});

type AgentRunFrameOptions = {
  basePath?: string;
  sessionPublicOrigin?: string;
  streamOptions: StreamGroupOptions;
  renderGroupOptions: (group: MessageGroupData) => NativeMessageGroupOptions;
  partDependencies: (part: BodyPart) => readonly unknown[];
  readerExpandedWork?: ReadonlySet<string>;
  isWorkExpanded: (key: string) => boolean;
  onToggleWork: (key: string, expanded: boolean) => void;
};
type FrameProps = { frame: AgentRunFrameRenderItem; options: AgentRunFrameOptions };
type BodyPart =
  | Exclude<AgentRunFrameRenderItem["parts"][number], { kind: "stream-run" }>
  | StreamGroupPart;
type PartResume = {
  elapsed: number;
  source: ProjectedContinuationSource;
  receipt?: { key: string; elapsed: number };
};
type PartInput = { part: BodyPart; options: AgentRunFrameOptions; resume?: PartResume };
type PartRange = {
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
      <For each={props.parts} keyed={(part) => `${part.kind}:${part.key}`}>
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
    </Show>
  );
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
    const keys = new Set(parts.map((part) => `${part.kind}:${part.key}`));
    for (const [key, range] of ranges) {
      if (!keys.has(key)) {
        retire(range);
        ranges.delete(key);
      }
    }
    const ordered = parts.map((value) => {
      const key = `${value.kind}:${value.key}`;
      const resume = resumes.get(key);
      const dependencies = [
        ...options.partDependencies(value),
        resume?.source,
        resume?.elapsed,
        resume?.receipt?.key,
      ];
      const input = { part: value, options, resume };
      const existing = ranges.get(key);
      if (existing) {
        if (!transcriptArraysEqual(existing.dependencies, dependencies)) {
          existing.dependencies = dependencies;
          existing.write(input);
        }
        return existing;
      }
      const start = document.createComment("frame-part");
      const end = document.createComment("/frame-part");
      parent.insertBefore(start, anchor);
      parent.insertBefore(end, anchor);
      const range = runWithOwner(owner, () =>
        createRoot((dispose): PartRange => {
          const [readInput, write] = createSignal<PartInput>(input, { ownedWrite: true });
          insert(parent, render(readInput), end);
          return { dependencies, start, end, write, dispose };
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
          opts.renderGroupOptions(shell).resolveReplyPreview,
          groups.flatMap((group) => group.messages),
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
  const sourcePreviews = actionOwner
    ? extractChatSourcePreviews({
        groups: replyGroups,
        answer: actionOwner.message,
        runId: frame.runId,
        basePath: opts.basePath,
        sessionPublicOrigin: opts.sessionPublicOrigin,
      })
    : [];
  const resumes = new Map<string, PartResume>();
  let stopped: unknown;
  const runParts = fragment
    ? fragment.source.parts.flatMap<BodyPart>((part) =>
        part.kind === "stream-run" ? part.parts : [part],
      )
    : bodyParts;
  for (const part of runParts) {
    const partGroups = chatItemGroups(part);
    const firstItem = partGroups[0]?.messages[0];
    const first = firstItem?.message;
    const wokenBy = readProjectedContinuation(first);
    const resumedAt = rawMessageTimestamp(first);
    const yieldedAt = rawMessageTimestamp(stopped);
    if (
      firstItem &&
      wokenBy &&
      resumedAt &&
      yieldedAt &&
      yieldedAt < resumedAt &&
      !readHandoffDisplay(stopped)
    ) {
      const elapsed = resumedAt - yieldedAt;
      const receipt =
        wokenBy === "subagent" && messageSubagentCompletions(first).length > 0
          ? { key: firstItem.key, elapsed }
          : undefined;
      resumes.set(`${part.kind}:${part.key}`, { elapsed, source: wokenBy, receipt });
    }
    stopped = partGroups.at(-1)?.messages.at(-1)?.message ?? stopped;
  }
  return {
    shell,
    actionOwner,
    frameReplyLine,
    bodyParts,
    firstBubbleKey,
    sourcePreviews,
    replyGroups,
    resumes,
  };
}

export function AgentRunFrame(props: FrameProps) {
  const statusParts = createMemo(() => agentRunFrameActiveStatusParts(props.frame));
  return (
    <Show when={statusParts()} fallback={<RunFrame frame={props.frame} options={props.options} />}>
      {(parts) => <StreamGroup parts={parts()} options={props.options.streamOptions} />}
    </Show>
  );
}

function WorkDetails(props: { manual: () => boolean; expanded: boolean; children: JSX.Element }) {
  const [retained, retain] = createSignal(false);
  let box: HTMLDivElement | undefined;
  let initial = true;
  let currentExpanded = false;
  let movement: Animation | undefined;
  onSettled(() => () => movement?.cancel());
  createLayoutMeasurement(
    () => props.expanded,
    (open) => {
      if (open === undefined) {
        return undefined;
      }
      currentExpanded = open;
      return () => {
        const element = box;
        const animate =
          !initial &&
          props.manual() &&
          element?.closest(".chat-thread, .chat-thread--preview-turn") &&
          typeof element.animate === "function" &&
          !matchMedia("(prefers-reduced-motion: reduce)").matches;
        initial = false;
        if (!element || !animate) {
          movement?.cancel();
          movement = undefined;
          retain(open);
          return;
        }
        if (movement?.playState === "running") {
          movement.reverse();
          return;
        }
        movement = element.animate(
          [
            { gridTemplateRows: "0fr", opacity: 0, overflow: "clip" },
            { gridTemplateRows: "1fr", opacity: 1, overflow: "clip" },
          ],
          {
            duration: 220,
            fill: "both",
            easing: "ease-in-out",
            direction: open ? "normal" : "reverse",
          },
        );
        retain(true);
        movement.onfinish = () => {
          movement?.cancel();
          movement = undefined;
          retain(currentExpanded);
        };
      };
    },
    { targets: () => [], measureWithoutTarget: true, changeTiming: "sync" },
  );
  return (
    <Show when={props.expanded || retained()}>
      <div class="chat-work-details" inert={!props.expanded} ref={(element) => (box = element)}>
        <div class="chat-work-items">{props.children}</div>
      </div>
    </Show>
  );
}

function RunFrame(props: FrameProps) {
  const state = createMemo(() => prepareFrame(props.frame, props.options));
  const liveRun = createMemo<string | undefined>((previous) =>
    props.frame.outcome.kind === "active" ? props.frame.runId : previous,
  );
  const shellOptions = createMemo(() => props.options.renderGroupOptions(state().shell));
  const footerReactionMessageKey = createMemo(() =>
    shellOptions().bubbleMode ? undefined : state().actionOwner?.key,
  );
  const firstBubbleKey = createMemo(() => state().firstBubbleKey);
  const completedFragment = () => Boolean(props.frame.fragment && !props.frame.fragment.last);
  const pause = createPauseIndicator(
    () => {
      const last = state().bodyParts.at(-1);
      return last?.kind === "stream" ? last : undefined;
    },
    () => props.options.streamOptions,
    () => state().bodyParts.at(-2)?.kind !== "activity-run",
  );
  const parts = createMemo(() => {
    const indicator = pause();
    return indicator ? [...state().bodyParts, indicator] : state().bodyParts;
  });
  const frameContent = [
    <FrameBody
      parts={parts()}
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
        const streamPart = () => {
          const value = part();
          return value.kind === "stream" ||
            value.kind === "reading-indicator" ||
            value.kind === "question"
            ? value
            : undefined;
        };
        let manualToggle = false;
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
                        aboveContent: options().readerExpandedWork?.has(work().key),
                        bubbleMode: options().streamOptions.bubbleMode,
                        onToggle: () => {
                          manualToggle = true;
                          options().onToggleWork(work().key, options().isWorkExpanded(work().key));
                        },
                        presentation: "continuation",
                      }}
                    />
                    <WorkDetails
                      manual={() => {
                        const requested = manualToggle;
                        manualToggle = false;
                        return requested;
                      }}
                      expanded={!props.frame.fragment && options().isWorkExpanded(work().key)}
                    >
                      <For each={work().groups} keyed={(group) => group.key}>
                        {(group) => (
                          <MessageGroupContent
                            group={group()}
                            options={groupOptions(group())}
                            footerReactionMessageKey={footerReactionMessageKey()}
                          />
                        )}
                      </For>
                    </WorkDetails>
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
    <Show when={props.frame.outcome.kind !== "active" && !completedFragment()}>
      <McpConnectCards groups={state().replyGroups} />
    </Show>,
    <Show when={state().sourcePreviews.length > 0}>
      <div
        class={["chat-reply-extra", { "chat-reply-extra--new": liveRun() === props.frame.runId }]}
      >
        <ChatLazyBoundary>
          <ChatSourcePreviews
            sources={state().sourcePreviews}
            fetchFavicon={props.options.streamOptions.fetchLinkFavicon}
          />
        </ChatLazyBoundary>
      </div>
    </Show>,
    <Show when={props.frame.outcome.kind === "interrupted"}>
      <div class="chat-tasks-status chat-turn-recap chat-turn-recap--continuation" role="status">
        {t("chat.composer.runInterrupted")}
      </div>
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
        frameHeader: props.frame.fragment?.first,
        frameFooter: props.frame.fragment?.last,
      }}
    />
  );
}
