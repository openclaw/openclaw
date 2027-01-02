import { Show } from "solid-js";
import { IconButton, iconButtonClass } from "../../../components/solid/icon-button.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { Menu, createMenuControls } from "../../../components/solid/menu.tsx";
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
  const controls = createMenuControls();
  const canArchiveCurrent = () =>
    items().some((item) => item.key === currentKey() && item.archivable);
  return (
    <Show when={props.model}>
      <div class="row side-chat-switcher" style={{ gap: "2px", flex: "none" }}>
        <Show when={!props.mobile && canArchiveCurrent()}>
          <IconButton
            class="side-chat-switcher__archive"
            icon="archive"
            label={t("chat.sessionHeader.archiveSideChat")}
            onClick={() => {
              const key = currentKey();
              if (key) {
                props.model?.onArchive?.(key);
              }
            }}
          />
        </Show>
        <Show
          when={
            items().some((item) => item.key !== currentKey()) ||
            (props.mobile && canArchiveCurrent())
          }
        >
          <Menu
            lazy
            controls={controls}
            id={id}
            class="side-chat-switcher__menu"
            placement="bottom-end"
            label={t("chat.sessionHeader.sideChats")}
            triggerClass={`${iconButtonClass({ size: 28 })} side-chat-switcher__trigger`}
            triggerAttributes={{ title: t("chat.sessionHeader.sideChats") }}
            items={items().map((item) => ({
              id: item.key,
              label: item.title,
              render: (attributes) => (
                <div
                  class="row"
                  role="none"
                  style={{ gap: "2px" }}
                  data-menu-row-start
                  data-menu-row-end
                >
                  <button
                    {...attributes}
                    type="button"
                    class="oc-menu-item"
                    style={{ flex: "1", "min-width": "0" }}
                  >
                    <span class="oc-menu-item__icon">
                      <span class="session-menu__icon" aria-hidden="true">
                        <Show when={item.key === currentKey()}>
                          <Icon name="check" />
                        </Show>
                      </span>
                    </span>
                    <span class="oc-menu-item__label oc-menu-item__label--text">{item.title}</span>
                    <span class="oc-menu-item__details session-menu__sub">{item.detail}</span>
                  </button>
                  <Show when={item.archivable}>
                    <button
                      type="button"
                      ref={controls.ref()}
                      class={`${iconButtonClass({ size: 28 })} side-chat-switcher__archive-item`}
                      aria-label={t("chat.sessionHeader.archiveSideChatNamed", {
                        title: item.title,
                      })}
                      title={t("chat.sessionHeader.archiveSideChat")}
                      onClick={(event) => {
                        event.stopPropagation();
                        props.model?.onArchive?.(item.key);
                      }}
                    >
                      <Icon name="archive" />
                    </button>
                  </Show>
                </div>
              ),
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
