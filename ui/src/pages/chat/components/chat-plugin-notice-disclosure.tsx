import type { JSX } from "@solidjs/web";
import { createSignal, Show, useContext } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import type { ChatItem } from "../../../lib/chat/chat-types.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { sharedPluginsProjection } from "../../../lib/reactive/shared-application-projections.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import { PluginView } from "../../../plugins/control-ui-view.solid.tsx";

export function PluginNoticeDisclosure(props: {
  item: Extract<ChatItem, { kind: "notice" }>;
  agentId?: string;
  sessionKey?: string;
  presented?: boolean;
  fallback: JSX.Element;
}) {
  const app = useOptionalApplication();
  const runtime = app?.plugins ? sharedPluginsProjection(app.plugins) : undefined;
  const contentPresented = useContext(ContentPresentation);
  const notice = () => props.item.pluginNotice!;
  const contributionKey = () => {
    const { pluginId, type, version } = notice();
    return pluginId + "/" + type + "@" + version;
  };
  const scopeKey = () =>
    props.presented !== false && contentPresented() && props.agentId && props.sessionKey
      ? JSON.stringify([props.agentId, props.sessionKey, notice().messageId, contributionKey()])
      : undefined;
  const registrationSignal = () =>
    runtime
      ?.read()
      .registrations("noticeViews")
      .find((entry) => entry.key === contributionKey())?.signal;

  return (
    <Show when={scopeKey()} keyed fallback={props.fallback}>
      <Show when={registrationSignal()} keyed fallback={props.fallback}>
        {(_signal) => {
          const [open, setOpen] = createSignal(false);
          return (
            <details
              class="chat-tool-msg-collapse"
              data-chat-row-key={props.item.key}
              data-ts={String(props.item.timestamp)}
              onToggle={(event) => setOpen(event.currentTarget.open)}
            >
              <summary class="chat-inline-disclosure chat-tool-msg-summary chat-tool-row">
                <span class="chat-tool-msg-summary__icon" aria-hidden="true">
                  <Icon name="fileText" />
                </span>
                <span class="chat-tool-row__title">{props.item.text}</span>
                <span class="chat-tool-row__chevron" aria-hidden="true">
                  <Icon name="chevronRight" />
                </span>
              </summary>
              <Show when={open()}>
                <PluginView
                  kind="noticeViews"
                  contributionKey={contributionKey()}
                  props={{
                    agentId: props.agentId,
                    sessionKey: props.sessionKey,
                    messageId: notice().messageId,
                    noticeType: notice().type,
                    data: notice().data,
                  }}
                />
              </Show>
            </details>
          );
        }}
      </Show>
    </Show>
  );
}
