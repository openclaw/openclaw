import type { ProgressCardStep } from "@openclaw/gateway-protocol";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { Errored, For, Loading, Show, createMemo, lazy, useContext } from "solid-js";
import { readNodePermissionRequest } from "../../../../../packages/gateway-protocol/src/node-permissions.js";
import { unwrapToolCallForDisplay } from "../../../../../src/agents/tool-display-call.js";
import { Icon } from "../../../components/solid/icon.tsx";
import { ShimmerLight } from "../../../components/solid/shimmer-light.tsx";
import { registerChatToolLabelsEnglish } from "../../../i18n/locales/en-chat-tool-labels.ts";
import type { ToolCard, ToolCardOutcome } from "../../../lib/chat/chat-types.ts";
import { readToolApprovalReviews } from "../../../lib/chat/tool-approval-reviews.ts";
import { resolveToolCallInput } from "../../../lib/chat/tool-call-input.ts";
import {
  isRoutineWidgetReceipt,
  resolveToolCardDisplay,
  resolveToolCardOutcome,
  type ToolCardOutput,
} from "../../../lib/chat/tool-cards.ts";
import { resolveToolDisplayIdentity } from "../../../lib/chat/tool-display-identity.ts";
import { liveToolDisplays } from "../../../lib/chat/tool-live-output.ts";
import { pathDisplayName } from "../../../lib/path-display.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectSource } from "../../../lib/reactive/projection.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import { PluginSurface } from "../../../plugins/control-ui-view.solid.tsx";
import { addressedSession } from "../chat-spawned-subagent.ts";
import { createToolRowOptions } from "../chat-tool-icon-demand.ts";
import { DiffStatChips } from "./chat-diff-stat.solid.tsx";
import { ChatImportBoundary } from "./chat-import-boundary.tsx";
import { ChatPermissionCard } from "./chat-message-deferred.tsx";
import { LoadingToolRow, ToolIcon } from "./chat-tool-card-chrome.tsx";
import type { ToolCardProps } from "./chat-tool-card-types.ts";
import { createToolOperationCopy } from "./chat-tool-operation-copy-loader.ts";
import { ToolOutcomeSummary } from "./chat-tool-outcome-summary.solid.tsx";
import { toolResultSurfaceProps } from "./chat-tool-render-model.ts";
import { resolveToolRowVerb } from "./chat-tool-row-presentation.ts";

registerEnglishCatalog(registerChatToolLabelsEnglish);

export const ToolCardBody = lazy(() => import("./chat-tool-card-row.solid.tsx"), {
  export: "ToolCardBody",
});

function progressReceiptSteps(value: unknown): ProgressCardStep[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) => {
    const step = asNullableRecord(entry);
    if (
      typeof step?.step !== "string" ||
      (step.status !== "pending" && step.status !== "in_progress" && step.status !== "completed")
    ) {
      return [];
    }
    return [{ step: step.step, status: step.status }];
  });
}

function progressReceiptLabel(card: ToolCard, outcome: ToolCardOutcome) {
  const args = asNullableRecord(card.args);
  const steps = progressReceiptSteps(args?.plan);
  const markdown = typeof args?.markdown === "string" ? args.markdown.trim() : "";
  const completed = steps.filter((step) => step.status === "completed").length;
  const current =
    steps.find((step) => step.status === "in_progress") ??
    steps.find((step) => step.status === "pending") ??
    steps.findLast((step) => step.status === "completed");
  return outcome === "skipped"
    ? t("sessionProgressCard.receipt.skipped")
    : outcome === "failed"
      ? t("sessionProgressCard.receipt.failed")
      : outcome === "running"
        ? t("sessionProgressCard.receipt.updating")
        : steps.length > 0
          ? t("sessionProgressCard.receipt.updated", {
              completed: String(completed),
              current: current?.step ?? "",
              total: String(steps.length),
            })
          : markdown
            ? t("sessionProgressCard.receipt.noteUpdated")
            : t("sessionProgressCard.receipt.cleared");
}

export function ToolApprovalReviews(props: { card: ToolCard }) {
  const reviews = createMemo(() => readToolApprovalReviews(props.card.details));
  return (
    <Show when={reviews().length > 0}>
      <div class="chat-tool-reviews">
        <For each={reviews()}>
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
    </Show>
  );
}

function ToolCardRowPlaceholder(props: ToolCardProps) {
  const operationCopy = createToolOperationCopy();
  const display = () => resolveToolDisplayIdentity(unwrapToolCallForDisplay(props.card).name);
  const input = createMemo(() => {
    const call = unwrapToolCallForDisplay(props.card);
    return resolveToolCallInput(call.name, asNullableRecord(call.args));
  });
  const outcome = () => resolveToolCardOutcome(props.card, props.options.runActive);
  const verb = () => resolveToolRowVerb(input(), outcome());
  const stat = () =>
    outcome() === "running" && (input().kind === "edit" || input().kind === "write")
      ? props.card.liveDiffStat
      : undefined;
  const activityCards = () => props.options.activityCards ?? [props.card];
  const running = () =>
    activityCards().some(
      (item) => resolveToolCardOutcome(item, props.options.runActive) === "running",
    );
  return (
    <LoadingToolRow
      iconLabel={display().name}
      running={running()}
      icon={
        <ToolIcon
          placeholder
          name={display().icon}
          tool={{ toolName: display().name, pluginToolIcons: props.options.pluginToolIcons }}
        />
      }
      outcome={
        <Show when={!props.options.expanded}>
          <ToolOutcomeSummary card={props.card} />
        </Show>
      }
    >
      <Show
        when={verb() && input().path}
        fallback={
          <span class={["chat-tool-msg-summary__label", { "text-shimmer": running() }]}>
            {}
            <Loading on={props.card}>
              <Errored fallback={() => null}>
                {operationCopy.label(
                  props.card,
                  outcome(),
                  addressedSession(
                    props.card,
                    props.options.subagents?.subagentSessions,
                    props.options.subagents?.recordedStopNames,
                  ),
                )}
              </Errored>
            </Loading>
            <ShimmerLight active={running()}>
              <Loading on={props.card}>
                <Errored fallback={() => null}>
                  {operationCopy.label(
                    props.card,
                    outcome(),
                    addressedSession(
                      props.card,
                      props.options.subagents?.subagentSessions,
                      props.options.subagents?.recordedStopNames,
                    ),
                  )}
                </Errored>
              </Loading>
            </ShimmerLight>
          </span>
        }
      >
        <span class={["chat-tool-row__verb", { "text-shimmer": running() }]}>
          {verb()}
          <ShimmerLight active={running()} text={verb()} />
        </span>
        <span class="chat-tool-row__target">{pathDisplayName(input().path!)}</span>
        <Show when={stat()}>{(value) => <DiffStatChips stat={value()} />}</Show>
      </Show>
    </LoadingToolRow>
  );
}

function ToolCardView(props: ToolCardProps & { output?: ToolCardOutput }) {
  const options = createToolRowOptions(() => props.options);
  let host: HTMLDivElement | undefined;
  const card = createMemo(() => resolveToolCardDisplay(props.card), { equals: false });
  const permission = () =>
    readNodePermissionRequest(asNullableRecord(card().details)?.permissionMissing);
  const outcome = () => resolveToolCardOutcome(card(), props.options.runActive);
  return (
    <Show
      when={permission()}
      fallback={
        <Show
          when={card().name.trim().toLowerCase() === "progress_card" && !props.hasChildren}
          fallback={
            <div
              ref={(element) => (host = element)}
              style={{
                display: isRoutineWidgetReceipt(card()) ? "none" : undefined,
              }}
              class={[
                "chat-tool-msg-collapse chat-tool-msg-collapse--manual",
                { "is-open": props.options.expanded },
              ]}
            >
              <ChatImportBoundary
                identity={[props.options.sessionKey, props.options.messageKey, card().id]}
                connected={() => Boolean(host?.isConnected)}
                fallback={() => (
                  <Show when={!props.options.hideSummary}>
                    <ToolCardRowPlaceholder
                      card={card()}
                      options={props.options}
                      hasChildren={props.hasChildren}
                    />
                  </Show>
                )}
              >
                <ToolCardBody
                  card={props.card}
                  displayCard={card()}
                  output={props.output}
                  options={options}
                  hasChildren={props.hasChildren}
                >
                  {props.children}
                </ToolCardBody>
              </ChatImportBoundary>
              <Show when={props.options.showApprovalReviews !== false}>
                <ToolApprovalReviews card={card()} />
              </Show>
            </div>
          }
        >
          <div class="chat-tool-msg-collapse chat-progress-card-receipt">
            <div class="chat-tool-msg-summary chat-tool-row" role="status">
              <span class="chat-tool-msg-summary__icon">
                <ToolIcon name="listChecks" />
              </span>
              <span class="chat-progress-card-receipt__text">
                {progressReceiptLabel(card(), outcome())}
              </span>
            </div>
          </div>
        </Show>
      }
    >
      {(request) => (
        <ChatPermissionCard request={request()} onRetry={props.options.onPermissionRetry} />
      )}
    </Show>
  );
}

export function ChatToolCard(props: ToolCardProps) {
  const presented = useContext(ContentPresentation);
  const outputProjection = createMemo(() => {
    const source = props.options.toolMessageSource;
    const { runId, callId, live, completed } = props.card;
    if (!source || !runId || !callId || !live || completed) {
      return undefined;
    }
    const retain =
      props.options.expanded &&
      resolveToolCardOutcome(props.card, props.options.runActive) === "running"
        ? props.options.retainGroupedToolOutput
        : undefined;
    const invocation = projectSource(source, {
      read: (messages) => {
        const message = messages.readToolMessage(runId, callId);
        return message && liveToolDisplays.get(message);
      },
      subscribe: (messages, notify) => {
        const stop = messages.subscribeToolMessage(runId, callId, notify);
        const release = retain?.();
        return () => {
          stop();
          release?.();
        };
      },
      equality: Object.is,
    });
    return createParkedProjection(
      invocation.read,
      () => presented() && (props.options.presented ?? true),
    );
  });
  const output = () => outputProjection()?.();
  return (
    <PluginSurface
      surface="tool-result"
      props={toolResultSurfaceProps(props.card, props.options, output())}
      presented={props.options.presented ?? true}
      enabled={props.options.mediaReadAllowed !== false}
      renderDefault={() => (
        <openclaw-chat-tool-card style={{ display: "contents" }}>
          <ToolCardView
            card={props.card}
            output={output()}
            options={props.options}
            hasChildren={props.hasChildren ?? Boolean(props.children)}
          >
            {props.children}
          </ToolCardView>
        </openclaw-chat-tool-card>
      )}
    />
  );
}
