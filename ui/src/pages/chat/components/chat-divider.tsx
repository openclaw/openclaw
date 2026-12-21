import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { JSX } from "@solidjs/web";
import { createMemo, Errored, For, lazy, Loading, Match, Show, Switch } from "solid-js";
import type { ModelCatalogEntry } from "../../../api/types.ts";
import {
  formatRawProviderLabel,
  modelMakerIconHint,
  providerDisplayLabel,
} from "../../../components/provider-icon-data.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { MarkdownHtml } from "../../../components/solid/markdown-html.tsx";
import { ProviderBrandIcon } from "../../../components/solid/provider-icon.tsx";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import type { ChatItem } from "../../../lib/chat/chat-types.ts";
import {
  buildQualifiedChatModelValue,
  normalizeChatModelProviderId,
} from "../../../lib/chat/model-ref.ts";
import { formatTimeMs } from "../../../lib/format.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { detectTextDirection } from "../../../lib/text-direction.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { ChatPermissionCard } from "./chat-message-deferred.tsx";
import { registerChatSearchTextBlock } from "./chat-search-highlight.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";

registerEnglishCatalog(registerChatMessageMetadataEnglish);

export type ChatNoticeProps = {
  item: Extract<ChatItem, { kind: "notice" }>;
  allowTextRecovery?: boolean;
  onPermissionRetry?: (message: string) => void;
  modelCatalog?: ModelCatalogEntry[];
  presented?: boolean;
  recovery?: Partial<
    Pick<
      ChatThreadProps,
      "sessionKey" | "messages" | "connected" | "selectedSession" | "historyState" | "userId"
    >
  > &
    Pick<
      ChatThreadProps,
      | "currentAgentId"
      | "fullMessageAgentId"
      | "failureActionsRunId"
      | "failureRetirement"
      | "onFocusComposer"
      | "runActive"
      | "onRetryRun"
      | "retryTimer"
      | "onChooseRunFailureModel"
      | "providerFailureContinue"
      | "onStartNewSession"
      | "runFailureModelsAction"
      | "onRefreshRunFailure"
      | "onDismissPendingInput"
    >;
};

const ChatSkillLearnedNotice = lazy(() => import("./chat-skill-learned-notice.tsx"), {
  export: "ChatSkillLearnedNotice",
});
const ModelProviderIcon = lazy(() => import("../../../lib/reactive/provider-presentation.tsx"), {
  export: "ModelProviderIcon",
});
const PluginNoticeDisclosure = lazy(() => import("./chat-plugin-notice-disclosure.tsx"), {
  export: "PluginNoticeDisclosure",
});

function SystemLine(props: {
  icon?: Extract<ChatItem, { kind: "divider" }>["icon"];
  label: string;
  children?: JSX.Element;
  metric?: string;
  title?: string;
}) {
  return (
    <div
      class="chat-divider__rule"
      role="separator"
      title={props.title}
      aria-label={[props.label, props.metric, props.title].filter(Boolean).join(", ")}
    >
      <span class="chat-divider__line" />
      <span class="chat-divider__label">
        <Show when={props.icon}>
          {(icon) => (
            <span class="chat-divider__icon" aria-hidden="true">
              <Icon name={icon()} />
            </span>
          )}
        </Show>
        <span class="chat-divider__title">{props.children ?? props.label}</span>
        <Show when={props.metric}>
          <span class="chat-divider__separator" aria-hidden="true">
            ·
          </span>
          <span class="chat-divider__metric">{props.metric}</span>
        </Show>
      </span>
      <span class="chat-divider__line" />
    </div>
  );
}

export function ChatDivider(props: { item: Extract<ChatItem, { kind: "divider" }> }) {
  return (
    <div
      class="chat-divider"
      data-chat-row-key={props.item.key}
      data-ts={String(props.item.timestamp)}
    >
      <SystemLine icon={props.item.icon} label={props.item.label} metric={props.item.metric} />
      <Show when={props.item.description}>
        <div class="chat-divider__details">
          <span class="chat-divider__description">{props.item.description}</span>
        </div>
      </Show>
    </div>
  );
}

function NoticeBody(props: { text: string }) {
  return (
    <MarkdownHtml
      ref={elementRef(registerChatSearchTextBlock)}
      class="chat-text chat-notice__body"
      dir={detectTextDirection(props.text)}
      markdown={props.text}
      options={{ codeBlockChrome: "none" }}
    />
  );
}

function InlineNotice(props: ChatNoticeProps) {
  return (
    <details
      class="chat-notice-inline"
      data-chat-row-key={props.item.key}
      data-ts={String(props.item.timestamp)}
    >
      <summary>
        <span class="chat-notice-inline__icon" aria-hidden="true">
          <Icon name={props.item.icon ?? "cpu"} />
        </span>
        <span class="chat-notice-inline__label">{props.item.label}</span>
        <Show when={props.item.showTimestamp}>
          <span class="chat-notice-inline__time">{formatTimeMs(props.item.timestamp)}</span>
        </Show>
        <span class="chat-notice-inline__chevron" aria-hidden="true">
          <Icon name="chevronRight" />
        </span>
      </summary>
      <NoticeBody text={props.item.text} />
    </details>
  );
}

function handoffProviders(change: ChatNoticeProps["item"]["modelChange"]) {
  if (!change) {
    return;
  }
  const from = parseProviderModelRef(change.from);
  const to = parseProviderModelRef(change.to);
  if (
    !from ||
    !to ||
    from.provider === to.provider ||
    (from.model !== to.model && from.model !== change.to && to.model !== change.from)
  ) {
    return;
  }
  const label = (provider: string) => {
    const name = providerDisplayLabel(provider);
    return name === provider ? formatRawProviderLabel(provider) : name;
  };
  return { from: label(from.provider), to: label(to.provider) };
}

function NoticeModel(props: {
  providerLabel?: string;
  value: string;
  prefix?: string;
  suffix?: string;
  catalog?: ModelCatalogEntry[];
}) {
  const reference = createMemo(() => parseProviderModelRef(props.value));
  const provider = () => normalizeChatModelProviderId(reference()?.provider ?? "");
  const catalogEntry = createMemo(() =>
    props.catalog?.find((candidate) => {
      const ref = parseProviderModelRef(
        buildQualifiedChatModelValue(candidate.id, candidate.provider),
      );
      return (
        ref?.model === reference()?.model &&
        normalizeChatModelProviderId(ref?.provider ?? "") === provider()
      );
    }),
  );
  const maker = () => modelMakerIconHint(catalogEntry() ?? { id: reference()?.model });
  const name = createMemo(() => {
    const entry = catalogEntry();
    return entry?.name.trim() || entry?.alias?.trim() || reference()?.model || props.value;
  });
  const icon = () => (
    <ProviderBrandIcon
      provider={provider()}
      presentation={catalogEntry()}
      family={maker()}
      class="chat-divider__icon"
    />
  );
  return (
    <span class="chat-divider__model" title={props.value}>
      <Show when={props.prefix}>
        <span class="chat-divider__model-affix">{props.prefix}</span>
      </Show>
      <Show when={provider()}>
        <Errored fallback={icon}>
          <Loading fallback={icon()}>
            <ModelProviderIcon
              provider={provider()}
              presentation={catalogEntry()}
              family={maker()}
              class="chat-divider__icon"
            />
          </Loading>
        </Errored>
      </Show>
      <bdi>{props.providerLabel ?? name()}</bdi>
      <Show when={props.suffix}>
        <span class="chat-divider__model-affix">{props.suffix}</span>
      </Show>
    </span>
  );
}

function ModelChangeLabel(props: {
  change: NonNullable<ChatNoticeProps["item"]["modelChange"]>;
  handoff: boolean;
  providers?: { from: string; to: string };
  catalog?: ModelCatalogEntry[];
}) {
  const parts = createMemo(() =>
    t(props.handoff ? "chat.systemNotice.contextHandoff" : "chat.systemNotice.modelChanged").split(
      /(\{from\}|\{to\})/u,
    ),
  );
  return (
    <>
      {parts()[0]}
      <For each={parts()}>
        {(part, index) =>
          part === "{from}" || part === "{to}" ? (
            <NoticeModel
              providerLabel={part === "{from}" ? props.providers?.from : props.providers?.to}
              value={part === "{from}" ? props.change.from : props.change.to}
              prefix={index() > 1 ? parts()[index() - 1] : undefined}
              suffix={index() === parts().length - 2 ? parts()[index() + 1] : undefined}
              catalog={props.catalog}
            />
          ) : null
        }
      </For>
    </>
  );
}

// A recorded handoff carries its inline sizes, or its hover detail when no sizes are known.
function isHandoff(item: ChatNoticeProps["item"]) {
  return Boolean(item.handoffMetric || item.handoffDetail);
}

function OrdinaryNotice(props: ChatNoticeProps) {
  const providers = createMemo(() =>
    isHandoff(props.item) ? handoffProviders(props.item.modelChange) : undefined,
  );
  return (
    <div
      class={[
        "chat-notice",
        { "chat-notice--model-change": Boolean(props.item.modelChange || props.item.sentenceCase) },
        props.item.tone === "danger" ? "chat-notice--danger callout danger" : "",
      ]}
      data-chat-row-key={props.item.key}
      data-ts={String(props.item.timestamp)}
      role={props.item.tone === "danger" ? "alert" : undefined}
    >
      <Show when={props.item.label}>
        <SystemLine
          icon={props.item.modelChange && !isHandoff(props.item) ? undefined : props.item.icon}
          label={
            providers() ? t("chat.systemNotice.contextHandoff", providers()!) : props.item.label!
          }
          metric={
            [
              props.item.handoffMetric,
              props.item.showTimestamp ? formatTimeMs(props.item.timestamp) : undefined,
            ]
              .filter(Boolean)
              .join(" · ") || undefined
          }
          title={props.item.handoffDetail}
        >
          <Show when={props.item.modelChange} fallback={props.item.label}>
            {(change) => (
              <ModelChangeLabel
                change={change()}
                handoff={isHandoff(props.item)}
                providers={providers()}
                catalog={props.modelCatalog}
              />
            )}
          </Show>
        </SystemLine>
      </Show>
      <Show when={props.item.description}>
        <div class="chat-divider__details">
          <span class="chat-divider__description">{props.item.description}</span>
        </div>
      </Show>
      <Show when={props.item.text}>
        <NoticeBody text={props.item.text} />
      </Show>
      <Show when={props.item.retiredPendingInput}>
        {(retired) => (
          <Show when={props.recovery?.onDismissPendingInput}>
            {(dismiss) => (
              <div class="chat-notice__actions">
                <button
                  class="btn btn--sm"
                  type="button"
                  aria-label={t("chat.pendingInputs.dismissCancelled", {
                    preview: retired().preview,
                  })}
                  onClick={() => dismiss()(retired().id)}
                >
                  {t("chat.pendingInputs.dismiss")}
                </button>
              </div>
            )}
          </Show>
        )}
      </Show>
    </div>
  );
}

export function ChatNoticeDetails(props: ChatNoticeProps) {
  return (
    <Switch
      fallback={
        <OrdinaryNotice
          item={props.item}
          recovery={props.recovery}
          modelCatalog={props.modelCatalog}
        />
      }
    >
      <Match when={props.item.pluginNotice}>
        <ChatLazyBoundary
          fallback={<OrdinaryNotice item={props.item} />}
          errorContent={<OrdinaryNotice item={props.item} />}
        >
          <PluginNoticeDisclosure
            item={props.item}
            agentId={props.recovery?.fullMessageAgentId ?? props.recovery?.currentAgentId}
            sessionKey={props.recovery?.sessionKey}
            presented={props.presented}
            fallback={<OrdinaryNotice item={props.item} />}
          />
        </ChatLazyBoundary>
      </Match>
      <Match when={props.item.permissionMissing}>
        <div data-chat-row-key={props.item.key} data-ts={String(props.item.timestamp)}>
          <ChatPermissionCard
            request={props.item.permissionMissing!}
            onRetry={props.onPermissionRetry}
          />
        </div>
      </Match>
      <Match when={props.item.collapsedBody && props.item.text}>
        <InlineNotice item={props.item} />
      </Match>
      <Match when={props.item.skillChanges}>
        <div data-chat-row-key={props.item.key} data-ts={String(props.item.timestamp)}>
          <ChatLazyBoundary>
            <ChatSkillLearnedNotice notice={props.item.skillChanges} />
          </ChatLazyBoundary>
        </div>
      </Match>
    </Switch>
  );
}
