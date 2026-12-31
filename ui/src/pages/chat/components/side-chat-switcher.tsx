import { Show } from "solid-js";
import { IconButton, iconButtonClass } from "../../../components/solid/icon-button.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { Menu } from "../../../components/solid/menu.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { SideChatSwitcher as SideChatSwitcherModel } from "../side-chats.ts";

registerEnglishCatalog(registerChatSessionEnglish);

let nextId = 0;

export function SideChatSwitcher(props: {
  model?: SideChatSwitcherModel | null;
  mobile?: boolean;
}) {
  const id = `chat-side-chats-${++nextId}`;
  const items = () => props.model?.items ?? [];
  const currentKey = () => props.model?.currentKey;
  return (
    <Show when={props.model}>
      <div class={["side-chat-switcher", { "side-chat-switcher--mobile": Boolean(props.mobile) }]}>
        <Show when={items().some((item) => item.key !== currentKey())}>
          <Menu
            lazy
            id={id}
            class="side-chat-switcher__menu"
            placement="bottom-end"
            label={t("chat.sessionHeader.sideChats")}
            triggerClass={`${iconButtonClass({ size: 28 })} side-chat-switcher__trigger`}
            triggerAttributes={{ title: t("chat.sessionHeader.sideChats") }}
            items={items().map((item) => ({
              id: item.key,
              label: item.title,
              icon: (
                <span class="session-menu__icon" aria-hidden="true">
                  <Show when={item.key === currentKey()}>
                    <Icon name="check" />
                  </Show>
                </span>
              ),
              details: <span class="session-menu__sub">{item.detail}</span>,
            }))}
            onSelect={(item) => props.model?.onSelect(item.id)}
            trigger={<Icon name={props.mobile ? "chevronDown" : "history"} />}
          />
        </Show>
        <Show when={props.model?.onNew}>
          <Show
            when={!props.mobile}
            fallback={
              <IconButton
                class="side-chat-switcher__new"
                icon="edit"
                label={t("chat.sessionHeader.newSideChat")}
                onClick={() => props.model?.onNew?.()}
              />
            }
          >
            <button
              type="button"
              class="btn btn--ghost btn--xs side-chat-switcher__new"
              aria-label={t("chat.sessionHeader.newSideChat")}
              onClick={() => props.model?.onNew?.()}
            >
              <Icon name="edit" />
              <span>{t("chat.sessionHeader.newSideChatShort")}</span>
            </button>
          </Show>
        </Show>
      </div>
    </Show>
  );
}
