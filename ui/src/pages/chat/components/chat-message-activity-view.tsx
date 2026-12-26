import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { JSX } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import { unwrapToolCallForDisplay } from "../../../../../src/agents/tool-display-call.js";
import { fnv1aUtf16 } from "../../../../../src/shared/fnv1a.js";
import { Icon } from "../../../components/solid/icon.tsx";
import type { MessageGroup as MessageGroupData, ToolCard } from "../../../lib/chat/chat-types.ts";
import {
  readToolApprovalReviewOutcome,
  readToolApprovalReviews,
  resolveToolApprovalReviewOutcome,
} from "../../../lib/chat/tool-approval-reviews.ts";
import {
  hasRecordedResult,
  projectCheck,
  readPreparedActivity,
  summarizeToolGroup,
} from "../../../lib/chat/tool-call-grouping.ts";
import { resolveToolCallInput } from "../../../lib/chat/tool-call-input.ts";
import {
  projectToolCardActivityOutcome,
  resolveToolCardOutcome,
} from "../../../lib/chat/tool-cards.ts";
import { resolveToolDisplayIdentity } from "../../../lib/chat/tool-display-identity.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { transcriptRunId } from "../chat-thread-run-identity.ts";
import { selectActivityHeadline } from "./chat-activity-headline-selection.ts";
import {
  ChatActivityHeadline,
  createActivityHeadlinePresentation,
} from "./chat-activity-headline.solid.tsx";
import { descendantCards } from "./chat-activity-operations.ts";
import {
  segmentActivityGroup,
  collectRenderableActivityGroup,
  hasActivityMedia,
  type ActivityGroupData,
  type ProjectedActivity,
} from "./chat-activity-projection.ts";
import { ChatCompactionActivity } from "./chat-compaction-activity.tsx";
import {
  ActivityOperation,
  PreparedActivityRow,
  LifecycleOperations,
} from "./chat-message-activity-operation.tsx";
import type {
  ActivityOperationProps,
  ActivityOperationGroup,
} from "./chat-message-bubble-options.ts";
import type { NativeMessageGroupOptions } from "./chat-message-group-options.ts";
import { ChatStatusNote } from "./chat-status-note.tsx";
import { syncToolDisclosureOverflow } from "./chat-tool-card-chrome.tsx";
import { createToolOperationCopy } from "./chat-tool-operation-copy-loader.ts";
import { ToolReviewOutcome } from "./chat-tool-outcome-summary.solid.tsx";

function prepareActivityGroup(
  copy: ReturnType<typeof createToolOperationCopy>,
  opts: NativeMessageGroupOptions,
  source: {
    data: ActivityGroupData;
    cardGroups: ActivityOperationGroup[];
    currentRunActivity: ReadonlySet<ReturnType<typeof readPreparedActivity>[number]>;
    activeGroup: boolean;
    visibleActivity: ReadonlySet<ProjectedActivity>;
    key: string;
  },
) {
  const {
    data,
    cardGroups,
    currentRunActivity: activeRunActivity,
    activeGroup,
    key: activityKey,
  } = source;
  const { firstGroup, entries, toolContexts } = data;
  const selectedCards = new Set<ToolCard>();
  const visibleGroups = [...cardGroups];
  for (const group of visibleGroups) {
    selectedCards.add(group.card);
    for (const card of group.executionCards ?? []) {
      selectedCards.add(card);
    }
    visibleGroups.push(...group.children);
  }
  const cards = [...selectedCards];
  const preparedByCard = new Map<ToolCard, ProjectedActivity>();
  const cardsByActivity = new Map<ProjectedActivity, ToolCard>();
  for (const card of cards) {
    const item = data.preparedByCard.get(card);
    if (item) {
      preparedByCard.set(card, item);
      cardsByActivity.set(item, card);
    }
  }
  const visibleActivity = [...source.visibleActivity].filter(
    (item) => !item.hideFromChannelProgress && !item.suppressChannelProgress,
  );
  const hasPreparedActivity = visibleActivity.length > 0;
  let activityKeys = data.activityKeys;
  const activityDisclosureId = `activity:${activityKey}`;
  const activityBodyId = `activity-body-${fnv1aUtf16(activityKey).toString(16)}`;
  const activityExpanded = opts.isToolMessageExpanded?.(activityDisclosureId) ?? false;
  const liveFallback = new Set<ProjectedActivity>();
  for (const { card } of visibleGroups) {
    if (preparedByCard.has(card) || data.suppressedCards.has(card)) {
      continue;
    }
    const context = toolContexts.get(card)!;
    const call = unwrapToolCallForDisplay(card);
    const outcome = resolveToolCardOutcome(card, opts.runActive);
    const item: ProjectedActivity = {
      itemId: card.id,
      sourceOrder: context.sourceOrder,
      toolCallId: card.callId,
      name: call.name,
      title: resolveToolDisplayIdentity(call.name).label,
      kind: "tool",
      phase: card.completed ? "end" : "start",
      ...projectToolCardActivityOutcome(outcome),
    };
    if (activityKeys === data.activityKeys) {
      activityKeys = new Map(activityKeys);
    }
    activityKeys.set(item, JSON.stringify([context.runId, card.callId ?? context.disclosureId]));
    preparedByCard.set(card, item);
    cardsByActivity.set(item, card);
    visibleActivity.push(item);
    if (
      activeGroup &&
      (!opts.activityRunId || !context.runId || context.runId === opts.activityRunId)
    ) {
      liveFallback.add(item);
    }
  }
  const order = (item: ProjectedActivity) => data.activityOrder.get(item) ?? item.sourceOrder!;
  visibleActivity.sort((a, b) => order(a) - order(b));
  const currentActivity = new Map<string, ProjectedActivity>();
  for (const item of visibleActivity) {
    if (activeRunActivity.has(item) || liveFallback.has(item)) {
      currentActivity.set(activityKeys.get(item)!, item);
    }
  }
  const raw = { cards: cardsByActivity, operation: copy.operation };
  const headline = selectActivityHeadline(
    [...currentActivity.values()],
    raw,
    opts.subagents?.subagentSessions,
    opts.subagents?.recordedStopNames,
  );
  const summarize = () => {
    const continuingExecutions = new Set<string>();
    if (
      activeGroup &&
      !visibleActivity.some((item) => item.kind !== "status" && item.status === "running")
    ) {
      for (const group of cardGroups) {
        if (
          !group.executionCards?.some(
            (card) => (preparedByCard.get(card) ?? card.activity)?.status === "running",
          )
        ) {
          continue;
        }
        for (const card of [group.card, ...descendantCards(group)]) {
          const item = preparedByCard.get(card);
          const key = item && activityKeys.get(item);
          if (key) {
            continuingExecutions.add(key);
          }
        }
      }
    }
    return summarizeToolGroup(visibleActivity, {
      activityKeys,
      cards: cardsByActivity,
      continuingExecutions,
      interrupted: opts.interruptedRunIds?.size
        ? (card) => {
            const runId = toolContexts.get(card)?.runId;
            return Boolean(
              runId &&
              opts.interruptedRunIds?.has(runId) &&
              resolveToolCardOutcome(card, opts.runActive) === "unrecorded",
            );
          }
        : undefined,
      describe: (operations, work) => copy.module().summarizeOperations(operations, work),
    });
  };
  const approvalReviews = cards.flatMap((card) => readToolApprovalReviews(card.details));
  const recordedReviewOutcomes = cards.flatMap((card) => {
    const outcome = readToolApprovalReviewOutcome(card.details);
    return outcome ? [outcome] : [];
  });
  const reviewOutcome = resolveToolApprovalReviewOutcome(approvalReviews, recordedReviewOutcomes);
  if (
    cardGroups.length === 0 &&
    visibleActivity.length === 0 &&
    approvalReviews.length === 0 &&
    !reviewOutcome &&
    !hasActivityMedia(entries)
  ) {
    return undefined;
  }
  const [step] = cardGroups;
  const stepActivity = step ? preparedByCard.get(step.card) : undefined;
  const stepCall = step && unwrapToolCallForDisplay(step.card);
  const stepInput =
    stepCall && resolveToolCallInput(stepCall.name, asNullableRecord(stepCall.args));
  const visibleCalls = new Set(visibleActivity.map((item) => item.toolCallId ?? item.itemId));
  const statusOnly =
    cardGroups.length === 0 &&
    visibleActivity.length > 0 &&
    visibleActivity.every((item) => item.kind === "status");
  const soleStep =
    (visibleActivity.length === 1 && visibleActivity[0]?.compaction && entries.length === 0) ||
    statusOnly ||
    (!activeGroup &&
      !headline &&
      !reviewOutcome &&
      approvalReviews.length === 0 &&
      cardGroups.length === 1 &&
      step !== undefined &&
      stepCall !== undefined &&
      stepCall.name.trim().toLowerCase() !== "view_image" &&
      !(stepActivity && hasRecordedResult(stepActivity) && projectCheck(stepCall)) &&
      (!hasPreparedActivity ||
        ((step.children.length > 0 || stepInput?.kind !== "edit" || Boolean(stepInput.path)) &&
          visibleCalls.size === 1 &&
          (stepActivity?.status === "completed" || stepActivity?.status === "failed") &&
          visibleCalls.has(stepActivity.toolCallId ?? stepActivity.itemId))));

  return {
    firstGroup,
    headline,
    resolveHeadline: (key: string) => {
      const matches = (item: ReturnType<typeof readPreparedActivity>[number]) =>
        (activeRunActivity.has(item) || liveFallback.has(item)) &&
        (item.toolCallId ?? item.itemId) === key;
      const recorded =
        visibleActivity.findLast(matches) ?? [...preparedByCard.values()].findLast(matches);
      return selectActivityHeadline(
        recorded ? [recorded] : [],
        raw,
        opts.subagents?.subagentSessions,
        opts.subagents?.recordedStopNames,
      );
    },
    summarize,
    reviewOutcome,
    approvalReviews,
    activityDisclosureId,
    activityBodyId,
    activityExpanded,
    activeGroup,
    nestedOnly: cardGroups.length > 0 && cardGroups.every(({ card }) => card.parentToolCallId),
    soleStep,
    statusOnly,
  };
}

type ActivityState = NonNullable<ReturnType<typeof prepareActivityGroup>>;
type ActivityEntries = (
  overrides: () => ReadonlyMap<ToolCard, ActivityOperationProps | null>,
  groups: () => readonly MessageGroupData[],
) => JSX.Element;

function ActivityGroupBody(props: {
  state: ActivityState;
  groups: readonly MessageGroupData[];
  options: NativeMessageGroupOptions;
  renderEntries: () => JSX.Element;
  inline?: boolean;
  liveBubble?: boolean;
  headlinePresentation?: ReturnType<typeof createActivityHeadlinePresentation>;
}) {
  let disclosureContent: HTMLSpanElement | undefined;
  const syncOverflow = (event: Event) => syncToolDisclosureOverflow(event, disclosureContent);
  const state = () => props.state;
  const summary = createMemo(() => state().summarize(), { lazy: true });
  const soleStep = () => state().soleStep && (state().statusOnly || !props.options.bubbleMode);
  const exposed = () => soleStep() || props.inline;
  const compact = () => Boolean(props.options.bubbleMode);
  const liveBubble = () =>
    compact() &&
    (props.liveBubble ??
      props.groups.some((group) => group.key === props.options.bubbleActivityGroupKey));
  return (
    <div
      hidden={props.headlinePresentation?.pending() ?? false}
      class={[
        "chat-activity-group",
        {
          "chat-activity-group--step": soleStep(),
          "chat-activity-group--nested": state().nestedOnly && !soleStep(),
          "chat-activity-group--inline": props.inline,
          "chat-activity-group--bubble": compact(),
          "chat-activity-group--working": liveBubble(),
          "is-open": !soleStep() && state().activityExpanded,
        },
      ]}
      data-explicitly-expanded={
        !exposed() &&
        state().activityExpanded &&
        props.options.isToolMessageExplicitlyExpanded?.(state().activityDisclosureId)
          ? "true"
          : undefined
      }
      data-file-session-key={state().firstGroup.senderSession?.sessionKey ?? undefined}
    >
      <Show when={!exposed()}>
        <button
          class="chat-inline-disclosure chat-activity-group__summary"
          type="button"
          aria-expanded={state().activityExpanded ? "true" : "false"}
          aria-controls={state().activityBodyId}
          aria-label={
            liveBubble() && !state().headline?.title ? t("chat.view.workingDetails") : undefined
          }
          onPointerEnter={syncOverflow}
          onFocus={syncOverflow}
          onClick={() =>
            props.options.onToggleToolMessageExpanded?.(
              state().activityDisclosureId,
              state().activityExpanded,
            )
          }
        >
          <ChatActivityHeadline
            bubbleMode={liveBubble() && !state().activityExpanded}
            contentRef={(element) => (disclosureContent = element)}
            activity={
              props.headlinePresentation ? props.headlinePresentation.selected() : state().headline
            }
            summary={summary()}
            pluginToolIcons={props.options.pluginToolIcons}
          />{" "}
          <openclaw-chat-tool-review-outcome style={{ display: "contents" }}>
            <ToolReviewOutcome
              outcome={state().reviewOutcome}
              reviewer={state().approvalReviews[0]?.label}
            />
          </openclaw-chat-tool-review-outcome>
          <span class="chat-tool-row__chevron" aria-hidden="true">
            <Icon name="chevronRight" />
          </span>
        </button>
      </Show>
      <div
        class="chat-activity-group__body"
        id={exposed() ? undefined : state().activityBodyId}
        hidden={!exposed() && !state().activityExpanded}
      >
        <Show when={exposed() || state().activityExpanded}>{props.renderEntries()}</Show>
      </div>
    </div>
  );
}

type ActivityGroupContentProps = {
  groups: readonly MessageGroupData[];
  options: NativeMessageGroupOptions;
  presentation: "standalone" | "continuation";
  renderEntries: ActivityEntries;
};

function ActivityOperationSegments(props: ActivityGroupContentProps & { data: ActivityGroupData }) {
  const operationCopy = createToolOperationCopy();
  const segments = createMemo(() => {
    const { data, groups, options } = props;
    const source = segmentActivityGroup(groups, options, data);
    const activeGroup = Boolean(
      options.runActive &&
      (options.activityGroupKey === undefined ||
        groups.some((group) => group.key === options.activityGroupKey)) &&
      (!options.activityRunId ||
        data.entries.some(({ message }) => transcriptRunId(message) === options.activityRunId)),
    );
    let boundary: string | undefined;
    return source.map((segment, index) => {
      if (segment.standalone) {
        boundary = segment.key;
        return { segment, boundary, prepared: undefined };
      }
      const { context, entries } = segment;
      const operations = entries.flatMap((entry) =>
        entry.operation ? [entry.operation.group] : (entry.message?.operations ?? []),
      );
      const selected = new Set([
        ...entries.flatMap((entry) => (entry.activity ? [entry.activity] : [])),
        ...operations.flatMap((operation) =>
          [operation.card, ...descendantCards(operation)].flatMap((card) => {
            const activity = context.state.preparedByCard.get(card);
            return activity ? [activity] : [];
          }),
        ),
      ]);
      const isTail = index === source.length - 1;
      const prepared = prepareActivityGroup(operationCopy, context.options, {
        data: context.state,
        cardGroups: operations,
        currentRunActivity: isTail ? context.state.currentRunActivity : new Set(),
        activeGroup: isTail && activeGroup,
        visibleActivity: selected,
        key: segment.key,
      });
      return { segment, boundary, prepared };
    });
  });
  const activeSegment = () => segments().at(-1);
  const headlinePresentation = createActivityHeadlinePresentation({
    get scope() {
      const active = activeSegment();
      return JSON.stringify([
        props.options.sessionKey,
        props.options.connectionEpoch,
        props.options.activityRunId ?? transcriptRunId(props.data.firstGroup.messages[0]?.message),
        props.data.firstGroup.key,
        active?.boundary,
        Boolean(active?.prepared),
      ]);
    },
    get activity() {
      const state = activeSegment()?.prepared;
      return state?.activityExpanded ? undefined : state?.headline;
    },
    resolveActivity: (key) => activeSegment()?.prepared?.resolveHeadline(key),
    get active() {
      const active = activeSegment();
      const state = active?.prepared;
      return Boolean(
        state?.activeGroup &&
        !state.activityExpanded &&
        !(state.soleStep && !props.options.bubbleMode) &&
        !active?.segment.inline,
      );
    },
  });

  return (
    <>
      <For each={segments()} keyed={(item) => item.segment.key}>
        {(item) => {
          const segment = () => item().segment;
          const isTail = () => item() === activeSegment();
          const prepared = () => item().prepared;
          const entries = () => (
            <For each={segment().entries} keyed={(entry) => entry.key}>
              {(entry) => (
                <Show
                  when={entry().operation}
                  fallback={
                    <Show
                      when={entry().message}
                      fallback={
                        <Show when={entry().activity}>
                          {(activity) => (
                            <Show
                              when={activity().compaction}
                              fallback={
                                <Show
                                  when={activity().kind !== "status"}
                                  fallback={<ChatStatusNote item={activity()} />}
                                >
                                  <PreparedActivityRow
                                    activity={activity()}
                                    options={props.options}
                                  />
                                </Show>
                              }
                            >
                              {(compaction) => <ChatCompactionActivity item={compaction()} />}
                            </Show>
                          )}
                        </Show>
                      }
                    >
                      {(message) =>
                        props.renderEntries(
                          () => message().overrides,
                          () => [message().group],
                        )
                      }
                    </Show>
                  }
                >
                  {(operation) => <ActivityOperation {...operation()} />}
                </Show>
              )}
            </For>
          );
          return (
            <Show
              when={segment().standalone}
              fallback={
                <Show when={prepared()}>
                  {(state) => (
                    <ActivityGroupBody
                      {...props}
                      groups={segment().context.groups}
                      options={segment().context.options}
                      state={state()}
                      renderEntries={entries}
                      headlinePresentation={isTail() ? headlinePresentation : undefined}
                      inline={segment().inline}
                      liveBubble={
                        isTail() &&
                        segment().context.groups.some(
                          (group) => group.key === segment().context.options.bubbleActivityGroupKey,
                        )
                      }
                    />
                  )}
                </Show>
              }
            >
              <Show when={segment().lifecycle} fallback={entries()}>
                <LifecycleOperations
                  kind={segment().lifecycle!}
                  operations={segment().entries.flatMap((entry) =>
                    entry.operation ? [entry.operation] : [],
                  )}
                />
              </Show>
            </Show>
          );
        }}
      </For>
    </>
  );
}

export function ActivityGroupContent(props: ActivityGroupContentProps) {
  const data = createMemo(() => collectRenderableActivityGroup(props.groups, props.options));
  const body = () => <ActivityOperationSegments {...props} data={data()!} />;

  return (
    <Show when={data()}>
      {(activity) => (
        <Show when={props.presentation === "standalone"} fallback={body()}>
          <div
            class="chat-group tool chat-group--turn-block chat-group--activity chat-group--with-footer"
            data-chat-row-key={activity().firstGroup.key}
          >
            <div class="chat-group-messages">{body()}</div>
          </div>
        </Show>
      )}
    </Show>
  );
}
