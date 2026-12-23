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
import { SessionLink } from "../../../components/solid/session-link.tsx";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import type { ChatItem } from "../../../lib/chat/chat-types.ts";
import {
  buildQualifiedChatModelValue,
  normalizeChatModelProviderId,
} from "../../../lib/chat/model-ref.ts";
import { formatTimeMs } from "../../../lib/format.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { parseAgentSessionKey } from "../../../lib/sessions/session-key.ts";
import { detectTextDirection } from "../../../lib/text-direction.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { ChatPermissionCard } from "./chat-message-deferred.tsx";
import { registerChatSearchTextBlock } from "./chat-search-highlight.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";

registerEnglishCatalog(registerChatMessageMetadataEnglish);

export type ChatNoticeProps = {
  item: Extract<ChatItem, { kind: "notice" }>;
  onOpenHelper?: (sessionKey: string) => void;
  onPermissionRetry?: (message: string) => void;
  modelCatalog?: ModelCatalogEntry[];
  presented?: boolean;
  recovery?: Partial<Pick<ChatThreadProps, "sessionKey">> &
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
  const undelivered = () =>
    /^(OpenClaw did not deliver a message this chat sent to )(.+) \(runId [^)\r\n]+\)(.*)$/su.exec(
      props.text,
    );
  return (
    <Show
      when={undelivered()}
      keyed
      fallback={
        <MarkdownHtml
          ref={elementRef(registerChatSearchTextBlock)}
          class="chat-text chat-notice__body"
          dir={detectTextDirection(props.text)}
          markdown={props.text}
          options={{ codeBlockChrome: "none" }}
        />
      }
    >
      {(notice) => (
        <div
          ref={elementRef(registerChatSearchTextBlock)}
          class="chat-text chat-notice__body"
          dir={detectTextDirection(props.text)}
        >
          <p>
            {notice[1]}
            <Show when={parseAgentSessionKey(notice[2])} fallback={t("tabs.chat")}>
              <SessionLink sessionKey={notice[2]} label={t("tabs.chat")} />
            </Show>
            {notice[3]}
          </p>
        </div>
      )}
    </Show>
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

function noticeModel(value: string, catalog?: ModelCatalogEntry[]) {
  const ref = parseProviderModelRef(value);
  const provider = normalizeChatModelProviderId(ref?.provider ?? "");
  const entry = catalog?.find((candidate) => {
    const route = parseProviderModelRef(
      buildQualifiedChatModelValue(candidate.id, candidate.provider),
    );
    return (
      route?.model === ref?.model &&
      normalizeChatModelProviderId(route?.provider ?? "") === provider
    );
  });
  return {
    value,
    provider,
    model: ref?.model,
    entry,
    family: modelMakerIconHint(entry ?? { id: ref?.model }),
    name: entry?.name.trim() || entry?.alias?.trim() || ref?.model || value,
  };
}

function handoffProvider(provider: string) {
  const name = providerDisplayLabel(provider);
  return name === provider ? formatRawProviderLabel(provider) : name;
}

function noticeChange(item: ChatNoticeProps["item"], catalog?: ModelCatalogEntry[]) {
  const change = item.modelChange;
  if (!change) {
    return undefined;
  }
  const from = noticeModel(change.from, catalog);
  const to = noticeModel(change.to, catalog);
  const handoff = isHandoff(item);
  let label = item.label;
  if (
    handoff &&
    from.provider &&
    to.provider &&
    from.provider !== to.provider &&
    (from.model === to.model || from.model === to.value || to.model === from.value)
  ) {
    from.name = handoffProvider(from.provider);
    to.name = handoffProvider(to.provider);
    label = t("chat.systemNotice.contextHandoff", { from: from.name, to: to.name });
  }
  return { from, to, label, handoff };
}

function NoticeModel(props: {
  model: ReturnType<typeof noticeModel>;
  prefix?: string;
  suffix?: string;
}) {
  const icon = (Component: typeof ProviderBrandIcon) => (
    <Component
      provider={props.model.provider}
      presentation={props.model.entry}
      family={props.model.family}
      class="chat-divider__icon"
    />
  );
  return (
    <span class="chat-divider__model" title={props.model.value}>
      <Show when={props.prefix}>
        <span class="chat-divider__model-affix">{props.prefix}</span>
      </Show>
      <Show when={props.model.provider}>
        <Errored fallback={() => icon(ProviderBrandIcon)}>
          <Loading fallback={icon(ProviderBrandIcon)}>{icon(ModelProviderIcon)}</Loading>
        </Errored>
      </Show>
      <bdi>{props.model.name}</bdi>
      <Show when={props.suffix}>
        <span class="chat-divider__model-affix">{props.suffix}</span>
      </Show>
    </span>
  );
}

function ModelChangeLabel(props: NonNullable<ReturnType<typeof noticeChange>>) {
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
              model={part === "{from}" ? props.from : props.to}
              prefix={index() > 1 ? parts()[index() - 1] : undefined}
              suffix={index() === parts().length - 2 ? parts()[index() + 1] : undefined}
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
  const change = createMemo(() => noticeChange(props.item, props.modelCatalog));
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
          label={change()?.label ?? props.item.label!}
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
          <Show when={change()} fallback={props.item.label}>
            {(model) => <ModelChangeLabel {...model()} />}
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
      <Show when={props.onOpenHelper && props.item.helperSessionKey}>
        {(sessionKey) => (
          <div class="chat-notice__actions">
            <button
              type="button"
              class="btn btn--sm"
              onClick={() => props.onOpenHelper?.(sessionKey())}
            >
              {t("chat.systemNotice.viewTaskUpdate")}
            </button>
          </div>
        )}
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
          onOpenHelper={props.onOpenHelper}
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
