import type { ProgressCardStep } from "@openclaw/gateway-protocol";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { For, Show, createMemo, lazy, useContext } from "solid-js";
import { readNodePermissionRequest } from "../../../../../packages/gateway-protocol/src/node-permissions.js";
import { registerChatToolLabelsEnglish } from "../../../i18n/locales/en-chat-tool-labels.ts";
import type { ToolCard, ToolCardOutcome } from "../../../lib/chat/chat-types.ts";
import {
  isRoutineWidgetReceipt,
  resolveToolCardDisplay,
  resolveToolCardOutcome,
  type ToolCardOutput,
} from "../../../lib/chat/tool-cards.ts";
import { resolveToolDisplayIdentity } from "../../../lib/chat/tool-display-identity.ts";
import { liveToolDisplays } from "../../../lib/chat/tool-live-output.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectSource } from "../../../lib/reactive/projection.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import { PluginSurface } from "../../../plugins/control-ui-view.solid.tsx";
import { descendantCards } from "./chat-activity-operations.ts";
import { ChatImportBoundary } from "./chat-import-boundary.tsx";
import type { ActivityOperationProps } from "./chat-message-bubble-options.ts";
import { ChatPermissionCard } from "./chat-message-deferred.tsx";
import { ToolIcon } from "./chat-tool-card-chrome.tsx";
import { ToolCardRowPlaceholder } from "./chat-tool-card-placeholder.tsx";
import type { ToolCardProps } from "./chat-tool-card-types.ts";
import { ToolApprovalReviews } from "./chat-tool-outcome-summary.solid.tsx";
import { toolResultSurfaceProps } from "./chat-tool-render-model.ts";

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

function ToolCardView(props: ToolCardProps & { output?: ToolCardOutput }) {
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
                recoveryTarget={
                  props.position
                    ? `${resolveToolDisplayIdentity(card().name).label} (${props.position})`
                    : undefined
                }
                fallback={() => (
                  <Show when={!props.options.hideSummary}>
                    <ToolCardRowPlaceholder card={card()} options={props.options} />
                  </Show>
                )}
              >
                <ToolCardBody
                  card={props.card}
                  displayCard={card()}
                  output={props.output}
                  options={props.options}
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
            position={props.position}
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

export function runningLifecycleOperation(operations: ActivityOperationProps[]) {
  return operations.findLast(
    ({ group, options }) => resolveToolCardOutcome(group.card, options.runActive) === "running",
  );
}

export function operationRunInterrupted(operation: ActivityOperationProps): boolean {
  const runId = operation.contexts.get(operation.group.card)?.runId;
  return Boolean(runId && operation.options.interruptedRunIds?.has(runId));
}

export function ActivityOperation(
  props: ActivityOperationProps & { hideSummary?: boolean; position?: number },
) {
  const context = () => props.contexts.get(props.group.card)!;
  const expanded = createMemo(
    () =>
      props.hideSummary ||
      (props.options.isToolExpanded?.(context().disclosureId, props.group.card) ?? false),
  );
  return (
    <ChatToolCard
      card={props.group.card}
      position={props.position}
      options={{
        ...props.options,
        messageKey: context().messageKey,
        interrupted: operationRunInterrupted(props),
        onOpenWorkspaceFile: context().onOpenWorkspaceFile,
        expanded: expanded(),
        hideSummary: props.hideSummary,
        onToggleExpanded: () =>
          props.options.onToggleToolExpanded?.(context().disclosureId, expanded()),
        activityCards: [props.group.card, ...descendantCards(props.group)],
        executionCards: props.group.executionCards,
      }}
      hasChildren={props.group.children.length > 0}
    >
      <Show when={expanded()}>
        <For
          each={props.group.children}
          keyed={(group) => group.card.callId ?? props.contexts.get(group.card)!.disclosureId}
        >
          {(group) => (
            <ActivityOperation group={group()} options={props.options} contexts={props.contexts} />
          )}
        </For>
      </Show>
    </ChatToolCard>
  );
}
