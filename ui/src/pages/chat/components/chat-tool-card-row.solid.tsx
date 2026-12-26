import { dynamic, type JSX } from "@solidjs/web";
import { createMemo, For, Loading, Match, Show, Switch } from "solid-js";
import { unwrapToolCallForDisplay } from "../../../../../src/agents/tool-display-call.js";
import type { ToolApprovalReview } from "../../../../../src/shared/tool-approval-reviews.js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatToolContentEnglish } from "../../../i18n/locales/en-chat-tool-content.ts";
import type { ToolCard, ToolCardOutcome } from "../../../lib/chat/chat-types.ts";
import { resolveToolCallView, type ToolCallView } from "../../../lib/chat/tool-call-view.ts";
import {
  formatDistinctCollapsedToolSummaryText as distinctSummaryText,
  formatCollapsedToolPreviewText,
  formatCollapsedToolSummaryText,
  resolveToolCardOutcome,
  type ToolCardOutput,
} from "../../../lib/chat/tool-cards.ts";
import { resolveToolDisplayIdentity } from "../../../lib/chat/tool-display-identity.ts";
import { resolveToolDisplay } from "../../../lib/chat/tool-display.ts";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import { pathDisplayName } from "../../../lib/path-display.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { projectOwner } from "../../../lib/reactive/projection.ts";
import {
  addressedSession,
  resolveSessionLaunchPresentation,
  resolveSpawnedSubagent,
  readSubagentCancellation,
  type SpawnedSubagent,
} from "../chat-spawned-subagent.ts";
import { HighlightedCommand, shellCommandPreview } from "./chat-command-highlight.solid.tsx";
import { DiffStatChips } from "./chat-diff-stat.solid.tsx";
import { OmittedMedia } from "./chat-message-attachment-status-solid.tsx";
import type { GroupedMessageOptions } from "./chat-message-bubble-options.ts";
import type { GroupedMessagePresentation } from "./chat-message-bubble-presentation.ts";
import { ExpandedToolCardContent } from "./chat-message-deferred.tsx";
import { MessageImages } from "./chat-message-images-solid.tsx";
import { SubagentName } from "./chat-subagent-badge.tsx";
import { ChatToolIcon, ToolIcon, syncToolDisclosureOverflow } from "./chat-tool-card-chrome.tsx";
import { toolCardRowIcon } from "./chat-tool-card-row-icon.ts";
import type { ToolCardProps } from "./chat-tool-card-types.ts";
import { isDeliveryTool } from "./chat-tool-delivery.ts";
import { catalogToolOperation, resolveToolOperation } from "./chat-tool-operation-copy.ts";
import { ToolOutcomeSummary } from "./chat-tool-outcome-summary.solid.tsx";
import { toolWorkspacePath, type ToolRenderOptions } from "./chat-tool-render-model.ts";
import {
  formatSessionLaunchLimit,
  resolveToolRowVerb,
  SESSION_LAUNCH_LIMIT_STYLE,
} from "./chat-tool-row-presentation.ts";

registerEnglishCatalog(registerChatToolContentEnglish);

function resolveCollapsedToolDetail(card: ToolCard, displayDetail: string | undefined) {
  if (displayDetail?.trim()) {
    return displayDetail;
  }
  return typeof card.args === "string"
    ? formatCollapsedToolPreviewText(card.inputText?.trim() ? card.inputText : card.args)
    : undefined;
}

function ToolRowLink(props: {
  kind: "file" | "subagent";
  label: JSX.Element;
  onOpen: () => void;
  openLabel?: string;
}) {
  return (
    <button
      class={`chat-tool-row__${props.kind}-link`}
      type="button"
      title={
        props.openLabel ??
        t(props.kind === "file" ? "chat.toolCards.openFile" : "chat.toolCards.openSubagent")
      }
      onClick={(event) => {
        event.stopPropagation();
        props.onOpen();
      }}
    >
      {props.label}
    </button>
  );
}

function ReviewStatus(props: { id: string }) {
  const app = useOptionalApplication();
  if (!app) {
    return <>{t("chat.toolCards.reviewUnavailable")}</>;
  }
  const client = projectOwner(
    app.gateway,
    (gateway) =>
      canCallGatewayMethod(gateway.snapshot, "reef.reviews.get", "operator.admin")
        ? gateway.snapshot.client
        : null,
    Object.is,
  );
  const reviews = projectOwner(app.sidebarAttention, (inbox) => inbox.reefReviews, Object.is);
  const status = createMemo<{
    client: ReturnType<typeof client.read>;
    value?: string;
  }>(async (previous) => {
    const current = client.read();
    if (previous?.client === current && previous?.value && previous.value !== "pending") {
      return previous;
    }
    if (current && reviews.read()?.some((review) => review.id === props.id)) {
      return { client: current, value: "pending" };
    }
    const result = await current
      ?.request<{ status: string }>("reef.reviews.get", { id: props.id })
      .catch(() => null);
    return { client: current, value: result?.status };
  });
  const label = () => {
    switch (status().value) {
      case "approved":
        return t("chat.toolCards.reviewApproved");
      case "rejected":
        return t("chat.toolCards.reviewRejected");
      case "unconfirmed":
        return t("chat.toolCards.reviewUnconfirmed");
      case "denied":
        return t("chat.toolCards.reviewDenied");
      case "none":
        return t("chat.toolCards.reviewHeld");
      case "pending":
        return t("chat.toolCards.waitingForReview");
      default:
        return t("chat.toolCards.reviewUnavailable");
    }
  };
  return <Loading fallback={t("common.loading")}>{label()}</Loading>;
}

export function ApprovalReviews(props: { reviews: ToolApprovalReview[] }) {
  return (
    <div class="chat-tool-reviews">
      <For each={props.reviews}>
        {(review) => {
          const adverse = ["denied", "timed_out", "aborted"].includes(review.status);
          const key =
            review.status === "in_progress"
              ? "reviewing"
              : review.status === "timed_out"
                ? "timedOut"
                : review.status;
          return (
            <div class="chat-tool-review" data-review-status={review.status}>
              <div class="chat-tool-review__header">
                <span class="chat-tool-review__icon">
                  <Icon name={adverse ? "shieldX" : "shieldCheck"} />
                </span>
                <span class="chat-tool-review__label">
                  {t(`chat.toolCards.review.${key}`, { reviewer: review.label })}
                </span>
                <For
                  each={[
                    { kind: "risk", level: review.riskLevel },
                    { kind: "authorization", level: review.userAuthorization },
                  ]}
                >
                  {(chip) => (
                    <Show when={chip.level}>
                      <span class="chat-tool-review__chip">
                        {t(`chat.toolCards.review.${chip.kind}`, { level: chip.level! })}
                      </span>
                    </Show>
                  )}
                </For>
              </div>
              <Show when={review.status !== "in_progress"}>
                <div class="chat-tool-review__rationale">
                  {review.rationale ?? t("chat.toolCards.review.noRationale")}
                </div>
              </Show>
            </div>
          );
        }}
      </For>
    </div>
  );
}

function ToolRowContent(props: {
  card: ToolCard;
  view: ToolCallView;
  outcome: ToolCardOutcome;
  running: boolean;
  label: JSX.Element;
  addressed?: { name?: string; names?: string[] };
  workspaceFilePath: string | null;
  onOpenWorkspaceFile?: ToolRenderOptions["onOpenWorkspaceFile"];
}) {
  const verb = () => resolveToolRowVerb(props.view, props.outcome);
  const target = () =>
    props.view.kind === "edit" || props.view.kind === "write"
      ? pathDisplayName(props.view.target!)
      : props.view.target;
  const stat = () =>
    props.outcome === "succeeded"
      ? props.view.stat
      : props.outcome === "running" && (props.view.kind === "edit" || props.view.kind === "write")
        ? props.card.liveDiffStat
        : undefined;
  return (
    <Switch
      fallback={
        <span class={["chat-tool-row__title", { "text-shimmer": props.running }]}>
          {props.label}
        </span>
      }
    >
      <Match when={readSubagentCancellation(props.card) && props.addressed?.name}>
        <span class={["chat-tool-row__title", { "text-shimmer": props.running }]}>
          <span class="chat-tool-row__verb">
            {resolveToolOperation(props.card, props.outcome).label}
          </span>{" "}
          <span class="chat-tool-row__subagent-name">{props.addressed?.name}</span>
        </span>
      </Match>
      <Match when={props.view.kind === "command" && props.view.command}>
        <Show when={props.view.target}>
          {(machine) => (
            <strong class="chat-tool-row__target" title={machine()}>
              {machine()}
            </strong>
          )}
        </Show>
        <span class="chat-tool-row__prompt">
          {t(
            props.outcome === "running"
              ? "chat.toolCards.running"
              : props.outcome === "succeeded" ||
                  (props.outcome === "failed" && props.card.exitCode !== undefined)
                ? "chat.toolCards.ran"
                : "chat.toolCards.run",
          )}
        </span>
        <code class={["chat-tool-row__cmd", { "text-shimmer": props.running }]}>
          <HighlightedCommand command={shellCommandPreview(props.view.command!)} />
        </code>
      </Match>
      <Match when={verb() && props.view.target}>
        <span class={["chat-tool-row__verb", { "text-shimmer": props.running }]}>{verb()}</span>
        <Show
          when={props.workspaceFilePath && props.onOpenWorkspaceFile}
          fallback={<span class="chat-tool-row__target">{target()}</span>}
        >
          <ToolRowLink
            kind="file"
            label={target()!}
            onOpen={() => props.onOpenWorkspaceFile?.({ path: props.workspaceFilePath! })}
          />
        </Show>
        <Show when={stat()}>{(value) => <DiffStatChips stat={value()} />}</Show>
        <Show
          when={
            !props.workspaceFilePath &&
            props.view.targetDetail &&
            props.view.kind !== "edit" &&
            props.view.kind !== "write"
          }
        >
          <span class="chat-tool-row__detail">{props.view.targetDetail}</span>
        </Show>
      </Match>
    </Switch>
  );
}

function SessionLaunchRowContent(props: {
  launch: NonNullable<ReturnType<typeof resolveSessionLaunchPresentation>>;
  subagent: SpawnedSubagent | null;
  onOpen?: () => void;
}) {
  const name = () => (
    <SubagentName
      name={props.launch.label ?? ""}
      sessionKey={props.launch.kind === "subagent" ? props.launch.childKey : undefined}
    />
  );
  return (
    <>
      <Show
        when={formatSessionLaunchLimit(props.launch)}
        fallback={
          <span class="chat-tool-row__verb">
            {t(`chat.toolCards.launch.${props.launch.kind}.${props.launch.phase}`)}
          </span>
        }
      >
        {(message) => <span style={SESSION_LAUNCH_LIMIT_STYLE}>{message()}</span>}
      </Show>
      <Show when={props.launch.label && !props.launch.capacity}>
        <Show
          when={props.onOpen}
          fallback={<span class="chat-tool-row__title chat-tool-row__subagent-name">{name()}</span>}
        >
          <ToolRowLink
            kind="subagent"
            label={name()}
            openLabel={t(
              props.launch.kind === "chat"
                ? "chat.toolCards.openChildChat"
                : "chat.toolCards.openSubagent",
            )}
            onOpen={() => props.onOpen?.()}
          />
        </Show>
      </Show>
    </>
  );
}

export function ToolCardRow(props: ToolCardProps & { displayCard?: ToolCard }) {
  let disclosureContent: HTMLSpanElement | undefined;
  const syncOverflow = (event: Event) => syncToolDisclosureOverflow(event, disclosureContent);
  const card = () => props.displayCard ?? props.card;
  const inline = () =>
    props.options.inlineCommands &&
    (view().kind === "command" || view().kind === "read" || view().kind === "search");
  const outcome = () => resolveToolCardOutcome(card(), props.options.runActive);
  const view = createMemo(() =>
    resolveToolCallView({ name: card().name, args: card().args, details: card().details }),
  );
  const display = createMemo(() =>
    resolveToolDisplayIdentity(unwrapToolCallForDisplay(card()).name),
  );
  const activityCards = () => props.options.activityCards ?? [card()];
  const running = () =>
    activityCards().some(
      (item) => resolveToolCardOutcome(item, props.options.runActive) === "running",
    );
  const workspaceFilePath = () => toolWorkspacePath(card(), view());
  const subagent = createMemo(() =>
    resolveSpawnedSubagent(card(), props.options.subagents?.subagentSessions),
  );
  const launch = createMemo(() =>
    resolveSessionLaunchPresentation(card(), outcome(), props.options.subagents?.subagentSessions),
  );
  const addressed = createMemo(
    () =>
      addressedSession(
        card(),
        props.options.subagents?.subagentSessions,
        props.options.subagents?.recordedStopNames,
      ),
    { lazy: true },
  );
  const operation = createMemo(() => catalogToolOperation(props.card, outcome(), addressed()), {
    lazy: true,
  });
  const rowLabel = () => {
    const verb = resolveToolRowVerb(view(), outcome());
    return verb && view().target
      ? `${verb} ${view().target}`
      : (operation()?.label ??
          resolveToolOperation(
            props.card,
            outcome(),
            addressed(),
            resolveToolDisplay({ name: card().name, args: card().args, detailMode: "raw" }).detail,
          ).label);
  };
  const blockedImage = () =>
    outcome() === "blocked" && unwrapToolCallForDisplay(card()).name === "view_image";
  const statusKey = () => {
    const state = outcome();
    if (inline() && state === "succeeded") {
      return "completed";
    }
    if (inline() && state === "running") {
      return view().command ? undefined : "running";
    }
    if (blockedImage()) {
      return "blocked";
    }
    if (state === "unrecorded" && props.options.interrupted) {
      return "interrupted";
    }
    if (
      props.options.expanded ||
      (state !== "blocked" && state !== "unknown" && state !== "unrecorded")
    ) {
      return undefined;
    }
    if (
      state === "unknown" &&
      card().toolOutput?.outcome === "unknown" &&
      view().kind === "command"
    ) {
      return "outcomeUnknown";
    }
    if (!inline() && (view().kind !== "generic" || launch() || !operation()?.showOutcome)) {
      return undefined;
    }
    return state === "unknown"
      ? "outcomeUnknown"
      : state === "unrecorded"
        ? "noResultRecorded"
        : "blocked";
  };
  const onOpenSubagent = () =>
    (subagent()?.session?.listed && props.options.subagents?.onOpenSubagent) ||
    props.options.subagents?.onOpenSession;
  const canOpenSubagent = () => Boolean(launch()?.childKey && onOpenSubagent());
  const hasSubagentAvatar = () =>
    launch()?.kind === "subagent" && Boolean(launch()?.label && launch()?.childKey);
  const handleOpenSubagent = () => {
    const childKey = launch()?.childKey;
    if (childKey) {
      onOpenSubagent()?.(childKey);
    }
  };
  const linkedRow = () => (workspaceFilePath() ? "file" : canOpenSubagent() ? "subagent" : null);
  const Row = dynamic(() => (linkedRow() ? "div" : "button"));
  const toggle = () => props.options.onToggleExpanded(card().id);
  const rowContent = () => (
    <>
      <Show when={!hasSubagentAvatar()}>
        <span
          class="chat-tool-msg-summary__icon"
          role="img"
          aria-label={display().name}
          title={display().name}
        >
          <ToolIcon
            name={
              readSubagentCancellation(card())
                ? "bot"
                : (toolCardRowIcon(view().kind, display().name) ?? display().icon)
            }
            tool={{ toolName: display().name, pluginToolIcons: props.options.pluginToolIcons }}
          />
        </span>
      </Show>
      <span ref={(element) => (disclosureContent = element)} class="chat-tool-disclosure__content">
        <Show
          when={launch()}
          fallback={
            <ToolRowContent
              card={card()}
              view={view()}
              outcome={outcome()}
              running={running()}
              label={
                <Show when={operation()?.reviewId} keyed fallback={rowLabel()}>
                  {(id) => <ReviewStatus id={id} />}
                </Show>
              }
              addressed={addressed()}
              workspaceFilePath={workspaceFilePath()}
              onOpenWorkspaceFile={props.options.onOpenWorkspaceFile}
            />
          }
        >
          {(spawned) => (
            <SessionLaunchRowContent
              launch={spawned()}
              subagent={subagent()}
              onOpen={canOpenSubagent() ? handleOpenSubagent : undefined}
            />
          )}
        </Show>
      </span>
      <Show when={statusKey()}>
        {(key) => (
          <span
            class={
              inline() || blockedImage()
                ? "chat-command-trail__status"
                : "chat-activity-group__outcome"
            }
            role={inline() || blockedImage() ? "status" : undefined}
          >
            {t(`chat.toolCards.${key()}`)}
          </span>
        )}
      </Show>
      <Show when={!props.options.expanded && !launch()?.capacity}>
        <ToolOutcomeSummary card={card()} delivery={operation()?.delivery} />
      </Show>
      <span class="chat-tool-row__chevron" aria-hidden="true">
        <Icon name="chevronRight" />
      </span>
    </>
  );
  return (
    <Row
      class={[
        "chat-inline-disclosure chat-tool-msg-summary chat-tool-row",
        {
          "chat-tool-row--running": running(),
          "chat-tool-row--command": view().kind === "command",
          "chat-tool-row--delivery":
            isDeliveryTool(display().name) || Boolean(operation()?.delivery),
          [`chat-tool-row--${linkedRow()}`]: Boolean(linkedRow()),
        },
      ]}
      type={linkedRow() ? undefined : "button"}
      aria-expanded={linkedRow() ? undefined : props.options.expanded ? "true" : "false"}
      onPointerEnter={syncOverflow}
      onFocus={linkedRow() ? undefined : syncOverflow}
      onFocusIn={linkedRow() ? syncOverflow : undefined}
      onClick={linkedRow() ? undefined : toggle}
    >
      <Show when={linkedRow()}>
        <button
          class="chat-tool-row__toggle"
          type="button"
          aria-expanded={props.options.expanded ? "true" : "false"}
          aria-label={rowLabel()}
          onClick={toggle}
        />
      </Show>
      {rowContent()}
    </Row>
  );
}

function ToolMessageSummary(props: {
  state: GroupedMessagePresentation;
  options: GroupedMessageOptions;
}) {
  let disclosureContent: HTMLSpanElement | undefined;
  const syncOverflow = (event: Event) => syncToolDisclosureOverflow(event, disclosureContent);
  const summary = createMemo(() => {
    const { singleToolCard, toolCards, markdown, images, isStandaloneToolMessage } = props.state;
    const hasImages = images.length > 0;
    const call = singleToolCard && unwrapToolCallForDisplay(singleToolCard);
    const singleToolDisplay = call
      ? resolveToolDisplay({
          name: call.name,
          args: call.args,
          detailMode: "explain",
        })
      : null;
    if (
      singleToolCard &&
      call &&
      (call.name === "view_image" || isDeliveryTool(call.name) || call.name === "message")
    ) {
      const outcome = resolveToolCardOutcome(singleToolCard, props.options.runActive);
      const operation = resolveToolOperation(singleToolCard, outcome);
      if (call.name !== "message" || operation.delivery) {
        const toolMessageLabel =
          call.name === "view_image" && outcome === "succeeded" && images.length > 1
            ? t("chat.toolCards.viewedImages", { count: String(images.length) })
            : call.name !== "view_image" && outcome === "failed" && !operation.delivery
              ? t("chat.toolCards.group.couldNotSend")
              : operation.label;
        return {
          singleToolDisplay,
          toolMessageLabel,
          reviewId: operation.reviewId,
          toolSummaryLabel: undefined,
          toolPreview: "",
        };
      }
    }
    const toolNames = [...new Set(toolCards.map((card) => card.name))];
    const singleToolDisplayDetail =
      singleToolCard && singleToolDisplay
        ? resolveCollapsedToolDetail(singleToolCard, singleToolDisplay.detail)
        : undefined;
    const toolSummaryLabelRaw = singleToolDisplayDetail
      ? !markdown || hasImages
        ? singleToolDisplayDetail
        : singleToolCard?.outputText?.trim()
          ? "output"
          : undefined
      : toolNames.length <= 3
        ? toolNames.join(", ")
        : `${toolNames.slice(0, 2).join(", ")} +${toolNames.length - 2} more`;
    const toolPreview =
      isStandaloneToolMessage && markdown ? (formatCollapsedToolPreviewText(markdown) ?? "") : "";
    const toolMessageLabelRaw =
      singleToolDisplay && (!markdown || hasImages)
        ? singleToolDisplay.label
        : t("chat.toolCards.toolOutput");
    const toolMessageLabel =
      formatCollapsedToolSummaryText(toolMessageLabelRaw) ?? toolMessageLabelRaw;
    const toolSummaryLabel = distinctSummaryText(toolSummaryLabelRaw, toolMessageLabel);
    return {
      singleToolDisplay,
      toolMessageLabel,
      reviewId: undefined,
      toolSummaryLabel,
      toolPreview,
    };
  });
  return (
    <button
      class="chat-inline-disclosure chat-tool-msg-summary"
      type="button"
      aria-expanded={props.state.toolMessageExpanded ? "true" : "false"}
      onPointerEnter={syncOverflow}
      onFocus={syncOverflow}
      onClick={() =>
        props.options.onToggleToolMessageExpanded?.(
          props.state.toolMessageDisclosureId,
          props.state.toolMessageExpanded,
        )
      }
    >
      <span class="chat-tool-msg-summary__icon">
        <Show when={summary().singleToolDisplay} fallback={<Icon name="zap" />}>
          <ChatToolIcon
            name={summary().singleToolDisplay!.icon}
            tool={{
              toolName: summary().singleToolDisplay!.name,
              pluginToolIcons: props.options.pluginToolIcons,
            }}
            style={{ display: "contents" }}
          />
        </Show>
      </span>
      <span ref={(element) => (disclosureContent = element)} class="chat-tool-disclosure__content">
        <span class="chat-tool-msg-summary__label">
          <Show when={summary().reviewId} keyed fallback={summary().toolMessageLabel}>
            {(id) => <ReviewStatus id={id} />}
          </Show>
        </span>
        <Show
          when={summary().toolSummaryLabel}
          fallback={
            <Show when={summary().toolPreview}>
              <span class="chat-tool-msg-summary__preview">{summary().toolPreview}</span>
            </Show>
          }
        >
          <span class="chat-tool-msg-summary__names">{summary().toolSummaryLabel}</span>
        </Show>
      </span>
      <span class="chat-tool-row__chevron" aria-hidden="true">
        <Icon name="chevronRight" />
      </span>
    </button>
  );
}

export function StandaloneToolRow(props: {
  state: GroupedMessagePresentation;
  options: GroupedMessageOptions;
}) {
  return (
    <>
      <ToolMessageSummary state={props.state} options={props.options} />
      <Show when={props.state.inspectedImage}>
        {(card) => (
          <>
            <div class="row chat-inspection">
              <MessageImages
                images={props.state.images}
                options={props.state.imageRenderOptions}
                previewBounds={{ width: 200, height: 140 }}
              />
              <Show when={props.state.toolRenderOptions.onOpenSidebar}>
                <span class="chat-tool-card__actions">
                  <button
                    class="chat-tool-card__action-btn"
                    type="button"
                    title={t("chat.toolCards.openDetailsTooltip")}
                    aria-label={t("chat.toolCards.openDetails")}
                    onClick={() =>
                      props.state.toolRenderOptions.onOpenSidebar?.({
                        kind: "tool-output",
                        card: card(),
                        sessionKey: props.options.sessionKey,
                        agentId: props.options.agentId,
                      })
                    }
                  >
                    <span class="chat-tool-card__action-icon">
                      <Icon name="panelRightOpen" />
                    </span>
                  </button>
                </span>
              </Show>
            </div>
            <Show when={!props.state.toolRenderOptions.onOpenSidebar}>
              <details class="chat-tool-wrapper-details">
                <summary>{t("chat.toolCards.openDetailsTooltip")}</summary>
                <ExpandedToolCardContent card={card()} options={props.state.toolRenderOptions} />
              </details>
            </Show>
            <OmittedMedia items={props.state.omittedMedia} />
          </>
        )}
      </Show>
    </>
  );
}

export function ToolCardBody(
  props: ToolCardProps & { displayCard: ToolCard; output?: ToolCardOutput },
) {
  const InlineToolPreview = dynamic(() => props.options.inlineCommands?.InlineToolPreview);
  return (
    <>
      <Show when={!props.options.hideSummary}>
        <ToolCardRow
          card={props.card}
          displayCard={props.displayCard}
          options={props.options}
          hasChildren={props.hasChildren}
        />
      </Show>
      <Show when={props.options.inlineCommands && !props.options.expanded && !props.hasChildren}>
        <InlineToolPreview card={props.displayCard} output={props.output} options={props.options} />
      </Show>
      <Show when={props.options.expanded}>
        <Show
          when={props.hasChildren}
          fallback={
            <div class="chat-tool-msg-body">
              <ExpandedToolCardContent
                card={props.card}
                output={props.output}
                options={props.options}
                commandInRow
              />
            </div>
          }
        >
          <div class="chat-tool-children">
            {props.children}
            <details class="chat-tool-wrapper-details">
              <summary>{t("chat.toolCards.toolInput")}</summary>
              <div class="chat-tool-msg-body">
                <ExpandedToolCardContent
                  card={props.card}
                  output={props.output}
                  options={props.options}
                />
              </div>
            </details>
          </div>
        </Show>
        <Show when={props.options.executionCards?.length}>
          <For each={props.options.executionCards}>
            {(execution) => (
              <Show
                when={props.options.onOpenSidebar}
                fallback={
                  <details class="chat-tool-wrapper-details">
                    <summary>{t("chat.toolCards.executionDetails")}</summary>
                    <div class="chat-tool-msg-body">
                      <ExpandedToolCardContent card={execution} options={props.options} />
                    </div>
                  </details>
                }
              >
                <button
                  class="btn btn--sm"
                  type="button"
                  onClick={() =>
                    props.options.onOpenSidebar?.({
                      kind: "tool-output",
                      card: execution,
                      sessionKey: props.options.sessionKey,
                      agentId: props.options.agentId,
                    })
                  }
                >
                  {t("chat.toolCards.executionDetails")}
                </button>
              </Show>
            )}
          </For>
        </Show>
      </Show>
    </>
  );
}
