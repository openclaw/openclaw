import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { JSX } from "@solidjs/web";
import { createMemo, For, lazy, merge, Show, type Component } from "solid-js";
import { readNodePermissionRequest } from "../../../../../packages/gateway-protocol/src/node-permissions.js";
import { unwrapToolCallForDisplay } from "../../../../../src/agents/tool-display-call.js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatToolContentEnglish } from "../../../i18n/locales/en-chat-tool-content.ts";
import type { ToolCard } from "../../../lib/chat/chat-types.ts";
import { readToolApprovalReviews } from "../../../lib/chat/tool-approval-reviews.ts";
import { isRoutineWidgetReceipt } from "../../../lib/chat/tool-cards.ts";
import { resolveToolDisplayIdentity } from "../../../lib/chat/tool-display-identity.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { PluginSurface } from "../../../plugins/control-ui-view.solid.tsx";
import { ChatImportBoundary } from "./chat-import-boundary.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { OmittedMedia } from "./chat-message-attachment-status-solid.tsx";
import type { ActivityOperationProps } from "./chat-message-bubble-options.ts";
import type { MessageContentProps as ContentProps } from "./chat-message-bubble-presentation.ts";
import {
  ChatPermissionCard,
  ExpandedToolCardContent,
  ToolPreview,
} from "./chat-message-deferred.tsx";
import { ChatToolIcon, LoadingToolRow } from "./chat-tool-card-chrome.tsx";
import { ToolCardRowPlaceholder } from "./chat-tool-card-placeholder.tsx";
import type { ToolCardOptions, ToolCardProps } from "./chat-tool-card-types.ts";
import { toolResultSurfaceProps } from "./chat-tool-render-model.ts";

registerEnglishCatalog(registerChatToolContentEnglish);

// Isolate row loading so a slow import cannot hide the live activity headline or its siblings.
function activityRow<P extends object>(Row: Component<P>, title: (props: P) => string) {
  return (props: P & { position: number }) => (
    <ChatLazyBoundary
      recoveryTarget={`${title(props)} (${props.position})`}
      fallback={
        <LoadingToolRow icon={null} running={false}>
          {t("common.loading")}
        </LoadingToolRow>
      }
    >
      <Row {...props} />
    </ChatLazyBoundary>
  );
}

const loadActivity = () => import("./chat-message-activity-operation.tsx");
export const ActivityOperation = activityRow(
  lazy(loadActivity, { export: "ActivityOperation" }),
  (row) => resolveToolDisplayIdentity(row.group.card.name).label,
);
export const PreparedActivityRow = activityRow(
  lazy(loadActivity, { export: "PreparedActivityRow" }),
  (row) => row.activity.title || resolveToolDisplayIdentity(row.activity.name).label,
);
export const LifecycleOperations = activityRow(
  lazy(loadActivity, { export: "LifecycleOperations" }),
  (row) => resolveToolDisplayIdentity(row.operations[0]?.group.card.name).label,
);

const loadToolCards = () => import("./chat-tool-cards.solid.tsx");
const Card = lazy(loadToolCards, { export: "ChatToolCard" });
function toolRecoveryTarget(card: ToolCard, position: number) {
  return `${resolveToolDisplayIdentity(unwrapToolCallForDisplay(card).name).label} (${position})`;
}

function ChatToolCard(props: ToolCardProps & { position: number }) {
  return (
    <ChatLazyBoundary
      recoveryTarget={toolRecoveryTarget(props.card, props.position)}
      hideError={isRoutineWidgetReceipt(props.card)}
      fallback={
        <Show when={!isRoutineWidgetReceipt(props.card)}>
          <ToolCardRowPlaceholder {...props} />
        </Show>
      }
    >
      <Card {...props} />
    </ChatLazyBoundary>
  );
}

const ApprovalReviews = lazy(loadToolCards, { export: "ToolApprovalReviews" });
function ToolApprovalReviews(props: { card: ToolCard; position: number }) {
  const reviews = createMemo(() => readToolApprovalReviews(props.card.details));
  return (
    <Show when={reviews().length > 0}>
      <ChatLazyBoundary
        recoveryTarget={`${toolRecoveryTarget(props.card, props.position)} · ${reviews()
          .map((review) => review.label)
          .join(", ")}`}
      >
        <ApprovalReviews {...props} />
      </ChatLazyBoundary>
    </Show>
  );
}

const StandaloneToolRow = lazy(() => import("./chat-tool-card-row.solid.tsx"), {
  export: "StandaloneToolRow",
});

type ToolMessageProps = ContentProps & {
  renderContents: () => JSX.Element;
};

export function InlineToolCards(props: {
  cards: ToolCard[];
  options: Omit<ToolCardOptions, "expanded" | "onToggleExpanded"> & {
    isToolExpanded?: (id: string, card?: ToolCard) => boolean;
    onToggleToolExpanded?: (id: string, expanded?: boolean) => void;
    toolCardOverrides?: ReadonlyMap<ToolCard, ActivityOperationProps | null>;
  };
}) {
  return (
    <div class="chat-tools-inline">
      <For each={props.cards} keyed={(card) => card.callId ?? card}>
        {(card, index) => {
          const disclosureId = () => `${props.options.messageKey}:toolcard:${index()}`;
          const expanded = createMemo(
            () => props.options.isToolExpanded?.(disclosureId(), card()) ?? false,
          );
          const options = merge(() => props.options, {
            get expanded() {
              return expanded();
            },
            onToggleExpanded: () =>
              props.options.onToggleToolExpanded?.(disclosureId(), expanded()),
          });
          return (
            <Show
              when={props.options.toolCardOverrides?.has(card())}
              fallback={<ChatToolCard card={card()} position={index() + 1} options={options} />}
            >
              <Show when={props.options.toolCardOverrides?.get(card())}>
                {(operation) => <ActivityOperation {...operation()} position={index() + 1} />}
              </Show>
            </Show>
          );
        }}
      </For>
    </div>
  );
}

export function AssistantViews(props: ContentProps) {
  const messageTimestamp = () => {
    const value = props.state().m.timestamp;
    return typeof value === "number" ? value : undefined;
  };
  return (
    <Show when={props.state().sourceRole === "assistant"}>
      <For each={props.state().assistantViewBlocks} keyed={false}>
        {(block) => {
          return (
            <div class="chat-tool-card__widget-host">
              <ToolPreview
                preview={block().preview}
                surface="chat_message"
                options={{
                  rawText: block().rawText ?? null,
                  canvasPluginSurfaceUrl: props.options.canvasPluginSurfaceUrl,
                  mediaReadAllowed: props.options.mediaReadAllowed,
                  boardProvider: props.options.boardProvider,
                  widgetLayout: props.options.widgetLayout,
                  embedSandboxMode: props.options.embedSandboxMode ?? "scripts",
                  allowExternalEmbedUrls: props.options.allowExternalEmbedUrls,
                  sessionKey: props.options.sessionKey,
                  messageTimestamp: messageTimestamp(),
                }}
              />
            </div>
          );
        }}
      </For>
    </Show>
  );
}

export function BubbleToolCards(props: ContentProps) {
  const options = merge(() => props.state().toolRenderOptions, {
    get showApprovalReviews() {
      return props.state().isStandaloneToolMessage ? false : undefined;
    },
  });
  return (
    <>
      <Show when={props.state().hasToolCards}>
        <Show
          when={
            props.state().isStandaloneToolMessage &&
            props.state().expandsSingleToolCard &&
            props.state().singleToolCard
          }
          fallback={<InlineToolCards cards={props.state().toolCards} options={options} />}
        >
          <openclaw-chat-tool-content style={{ display: "contents" }}>
            <ExpandedToolCardContent
              card={props.state().singleToolCard!}
              options={props.state().toolRenderOptions}
            />
          </openclaw-chat-tool-content>
        </Show>
      </Show>
      <Show when={props.state().isStandaloneToolMessage && props.state().failedToolCard}>
        <openclaw-chat-tool-outcome style={{ display: "contents" }}>
          <div class="chat-tool-card__outcome">
            {props.state().failedToolCard!.exitCode !== undefined &&
            props.state().failedToolCard!.exitCode !== 0
              ? t("chat.toolCards.exitCode", {
                  code: String(props.state().failedToolCard!.exitCode),
                })
              : t("chat.toolCards.failed")}
          </div>
        </openclaw-chat-tool-outcome>
      </Show>
    </>
  );
}

function ToolMessageFallback(props: ToolMessageProps) {
  const identity = () => {
    const card = props.state().singleToolCard;
    return card ? resolveToolDisplayIdentity(unwrapToolCallForDisplay(card).name) : null;
  };
  let host: HTMLDivElement | undefined;
  return (
    <div
      ref={(element) => (host = element)}
      style={{
        display:
          props.state().singleToolCard && isRoutineWidgetReceipt(props.state().singleToolCard!)
            ? "none"
            : undefined,
      }}
      class={[
        "chat-tool-msg-collapse chat-tool-msg-collapse--manual",
        { "is-open": props.state().toolMessageExpanded },
      ]}
    >
      <ChatImportBoundary
        identity={[props.options.sessionKey, props.messageKey]}
        connected={() => Boolean(host?.isConnected)}
        fallback={() => (
          <LoadingToolRow
            icon={
              <Show when={identity()} fallback={<Icon name="zap" />}>
                {(display) => (
                  <ChatToolIcon
                    name={display().icon}
                    tool={{
                      toolName: display().name,
                      pluginToolIcons: props.options.pluginToolIcons,
                    }}
                    style={{ display: "contents" }}
                  />
                )}
              </Show>
            }
          >
            <span class="chat-tool-msg-summary__label">
              {identity() && !props.state().markdown && props.state().images.length === 0
                ? identity()!.label
                : t("chat.toolCards.toolOutput")}
            </span>
          </LoadingToolRow>
        )}
      >
        <StandaloneToolRow state={props.state()} options={props.options} />
      </ChatImportBoundary>
      <Show
        when={props.state().toolMessageExpanded}
        fallback={<OmittedMedia items={props.state().omittedMedia} />}
      >
        <Show when={!props.state().inspectedImage}>
          <div class="chat-tool-msg-body">{props.renderContents()}</div>
        </Show>
      </Show>
      <For each={props.state().toolCards} keyed={(card) => card.callId ?? card}>
        {(card, index) => (
          <openclaw-chat-tool-reviews style={{ display: "contents" }}>
            <ToolApprovalReviews card={card()} position={index() + 1} />
          </openclaw-chat-tool-reviews>
        )}
      </For>
    </div>
  );
}

export function ToolMessage(props: ToolMessageProps) {
  const permission = () =>
    readNodePermissionRequest(
      asNullableRecord(props.state().singleToolCard?.details)?.permissionMissing,
    );
  return (
    <Show
      when={permission()}
      fallback={
        <Show when={props.state().singleToolCard} fallback={<ToolMessageFallback {...props} />}>
          {(card) => (
            <PluginSurface
              surface="tool-result"
              props={toolResultSurfaceProps(card(), {
                ...props.state().toolRenderOptions,
                expanded: props.state().toolMessageExpanded,
              })}
              presented={props.options.presented ?? true}
              enabled={props.options.mediaReadAllowed !== false}
              renderDefault={() => <ToolMessageFallback {...props} />}
            />
          )}
        </Show>
      }
    >
      {(request) => (
        <ChatPermissionCard request={request()} onRetry={props.options.onPermissionRetry} />
      )}
    </Show>
  );
}
