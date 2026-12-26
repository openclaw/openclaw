import { createSignal, createUniqueId, Show, useContext } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { Menu } from "../../../components/solid/menu.tsx";
import { t } from "../../../lib/reactive/i18n.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import type { BindPluginActions, PluginActionItem } from "../../../plugins/control-ui-actions.ts";
import { MESSAGE_ACTION_BUTTON_CLASS, MessageActionButton } from "./chat-message-action-button.tsx";

export function MessagePluginActions(props: {
  sessionKey: string;
  agentId?: string;
  messageId: string;
}) {
  const presented = useContext(ContentPresentation);
  const menuId = `message-actions-${createUniqueId()}`;
  const [readActions, setReadActions] = createSignal<() => readonly PluginActionItem[]>();
  const bindActions: BindPluginActions = (read) => {
    setReadActions(() => read);
    return () => setReadActions(undefined);
  };
  const actions = () => readActions()?.() ?? [];
  return (
    <>
      <Show
        when={actions().length > 1}
        fallback={
          <Show when={actions()[0]}>
            {(action) => (
              <MessageActionButton
                label={action().label}
                icon={action().icon}
                disabled={action().disabled}
                onClick={() => action().run()}
              />
            )}
          </Show>
        }
      >
        <Menu
          id={menuId}
          label={t("pluginUi.messageActions")}
          triggerClass={MESSAGE_ACTION_BUTTON_CLASS}
          triggerAttributes={{ title: t("pluginUi.messageActions") }}
          trigger={<Icon name="moreHorizontal" />}
          lazy="while-open"
          items={actions().map((action) => ({
            id: action.key,
            label: action.label,
            disabled: action.disabled,
            icon: <Icon name={action.icon} />,
          }))}
          onSelect={(item) =>
            actions()
              .find((action) => action.key === item.id)
              ?.run()
          }
        />
      </Show>
      <openclaw-plugin-contributions
        class="chat-message-plugins"
        prop:kind="message"
        prop:presented={presented()}
        prop:sessionKey={props.sessionKey}
        prop:agentId={props.agentId}
        prop:messageId={props.messageId}
        prop:bindActionMenu={bindActions}
      />
    </>
  );
}
