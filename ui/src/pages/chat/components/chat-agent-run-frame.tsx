import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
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
  refresh,
  Repeat,
  runWithOwner,
  Show,
  Switch,
  untrack,
  type Accessor,
} from "solid-js";
import { messageSubagentCompletions } from "../../../../../src/shared/subagent-completion.js";
import { ignoreOptionalImportFailure } from "../../../app/stale-chunk-reload.ts";
import { parseGitHubLinkTarget } from "../../../components/github-link-target.ts";
import { normalizeMarkdownRenderOptions } from "../../../components/markdown-render-options.ts";
import { parseLocalMarkdownSessionUrl } from "../../../components/markdown-session-links.ts";
import { normalizeMarkdownInput, parseMarkdownTokens } from "../../../components/markdown.ts";
import type { MessageGroup as MessageGroupData } from "../../../lib/chat/chat-types.ts";
import { extractTextCached } from "../../../lib/chat/message-extract.ts";
import type { extractChatSourcePreviews } from "../../../lib/chat/source-previews.ts";
import { extractToolCardsCached, resolveToolCardOutcome } from "../../../lib/chat/tool-cards.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { createTimeout } from "../../../lib/reactive/timers.ts";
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
    let insertionPoint = parent.firstChild;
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
        insertionPoint = existing.end.nextSibling;
        return existing;
      }
      const start = document.createComment("frame-part");
      const end = document.createComment("/frame-part");
      parent.insertBefore(start, insertionPoint);
      parent.insertBefore(end, insertionPoint);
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
    ? prepareSources({
        groups: replyGroups,
        answer: actionOwner.message,
        runId: frame.runId,
        basePath: opts.basePath,
        sessionPublicOrigin: opts.sessionPublicOrigin,
      })
    : null;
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

function sourceKey(url: unknown) {
  return typeof url === "string" ? URL.parse(url)?.href.split("#")[0] : undefined;
}

function prepareSources(input: Parameters<typeof extractChatSourcePreviews>[0]) {
  const { answer, groups, runId, basePath, sessionPublicOrigin: publicOrigin } = input;
  const text = extractTextCached(answer) ?? "";
  if (text.length > 30_000 || !/https?:|www\.|\][(:]/iu.test(text)) {
    return null;
  }
  const results = groups
    .flatMap((group) => (group.runId === runId ? group.messages : []))
    .flatMap(({ message }) => (message ? extractToolCardsCached(message) : []))
    .filter(({ name }) => name === "web_search" || name === "web_fetch")
    .filter((card) => card.runId === runId && resolveToolCardOutcome(card, false) === "succeeded");
  const count = () => {
    const recorded = new Map<string, string>();
    for (const { name, details, outputText } of results) {
      const source =
        details === undefined && outputText && outputText.length <= 100_000
          ? safeParseJsonRecord(outputText)
          : asNullableRecord(details);
      const search = source?.kind === "answer" ? source.citations : source?.results;
      const rows = name === "web_fetch" ? [source] : search;
      for (const row of Array.isArray(rows) ? rows.slice(0, 20) : []) {
        const url = sourceKey(asNullableRecord(row)?.url);
        const final = name === "web_fetch" ? sourceKey(source?.finalUrl) : url;
        if (url && final && (url !== final || !recorded.has(url))) {
          recorded.set(url, final).set(final, final);
        }
      }
    }
    const links = new Set<string>();
    const scope = { basePath, publicOrigin };
    const options = normalizeMarkdownRenderOptions();
    const tokens = parseMarkdownTokens(normalizeMarkdownInput(text), options);
    for (const child of tokens.flatMap((token) => token.children ?? [])) {
      const key = child.type === "link_open" && sourceKey(child.attrGet("href"));
      const url = key && recorded.get(key);
      if (url && !parseGitHubLinkTarget(url) && !parseLocalMarkdownSessionUrl(url, scope)) {
        links.add(url);
      }
    }
    return Math.min(links.size, 8);
  };
  return results.length ? { ...input, count } : null;
}

async function loadSourceMatcher() {
  try {
    const { extractChatSourcePreviews } = await import("../../../lib/chat/source-previews.ts");
    return extractChatSourcePreviews;
  } catch (error) {
    ignoreOptionalImportFailure(error);
    return null;
  }
}

function SourcePreviewSpace(props: { count: () => number }) {
  const count = createMemo(() => props.count());
  return (
    <Show when={count() > 0}>
      <openclaw-chat-sources class="chat-source-strip chat-source-reservation" aria-hidden="true">
        <div class="chat-source-strip__label">&nbsp;</div>
        <div class="chat-source-strip__cards">
          <Repeat count={count()}>
            {() => (
              <div class="chat-source-strip__item chat-source-reservation__card">
                <span class="chat-source-card__title">&nbsp;</span>
                <span class="chat-source-card__domain">&nbsp;</span>
              </div>
            )}
          </Repeat>
        </div>
      </openclaw-chat-sources>
    </Show>
  );
}

function RunFrame(props: FrameProps) {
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
        const streamPart = () => {
          const value = part();
          return value.kind === "stream" ||
            value.kind === "reading-indicator" ||
            value.kind === "question"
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
    <Show when={props.frame.outcome.kind !== "active" && !completedFragment()}>
      <McpConnectCards groups={state().replyGroups} />
    </Show>,
    <Show when={state().sourcePreviews}>
      {(input) => {
        const match = createMemo(loadSourceMatcher);
        const retry = () => void refresh(match);
        createTimeout(retry, () => (match() ? undefined : 1_000));
        onSettled(() => listen(window, "online", retry));
        const sources = createMemo(() => match()?.(input()) ?? []);
        return (
          <ChatLazyBoundary fallback={<SourcePreviewSpace count={input().count} />}>
            <Show when={sources().length > 0}>
              <ChatSourcePreviews
                sources={sources()}
                fetchFavicon={props.options.streamOptions.fetchLinkFavicon}
              />
            </Show>
          </ChatLazyBoundary>
        );
      }}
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
