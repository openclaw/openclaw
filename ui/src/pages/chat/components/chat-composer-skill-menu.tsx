import { lazy, Show } from "solid-js";
import { MenuHeading } from "../../../components/solid/menu-heading.tsx";
import { getSkillDisplayName, getSlashCommandDescription } from "../../../lib/chat/commands.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { paneDomId } from "./chat-composer-dom.ts";
import {
  ComposerCommandWindow,
  ComposerMenu,
  ComposerMenuLoadingRows,
} from "./chat-composer-menu.tsx";
import {
  getActiveSkillMenuOptionId,
  isSkillMenuVisible,
  skillOptionId,
  type SkillMenu as SkillMenuState,
  type SkillMenuHost,
} from "./chat-composer-skill-menu-state.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

const SkillMenuOptions = lazy(() => import("./chat-composer-skill-menu-options.tsx"), {
  export: "SkillMenuOptions",
});

export function SkillMenu(props: { menu: SkillMenuState; host: SkillMenuHost }) {
  const state = () => props.menu.state;
  const loading = () => state().skillCommandRefreshPending || state().skillMenuItems.length === 0;
  return (
    <Show when={isSkillMenuVisible(state())}>
      <ComposerMenu
        getTextarea={() => props.host.getTextarea()}
        id={paneDomId(props.host.paneId, "skill-menu-listbox")}
        class="skill-menu"
        label={t("chat.skills.menu")}
        revision={state().skillMenuItems}
        activeId={getActiveSkillMenuOptionId(state(), props.host.paneId)}
      >
        <div class="slash-menu-group">
          <MenuHeading label={t(loading() ? "chat.skills.loading" : "chat.skills.label")} />
          <Show when={!loading()}>
            <ComposerCommandWindow
              commands={state().skillMenuItems}
              offset={0}
              count={state().skillMenuItems.length}
              active={state().skillMenuIndex}
            >
              {(rows) => (
                <ChatLazyBoundary
                  fallback={
                    <ComposerMenuLoadingRows
                      activeId={getActiveSkillMenuOptionId(state(), props.host.paneId)}
                      rows={rows().map((position) => ({
                        position,
                        id: skillOptionId(props.host.paneId, position.command),
                        name: getSkillDisplayName(position.command),
                        description: getSlashCommandDescription(position.command),
                        select: () => props.menu.select(position.command, props.host),
                        hover: () => props.menu.hover(position.index),
                      }))}
                    />
                  }
                  onClose={() => props.menu.reset()}
                >
                  <SkillMenuOptions items={rows()} menu={props.menu} host={props.host} />
                </ChatLazyBoundary>
              )}
            </ComposerCommandWindow>
          </Show>
        </div>
      </ComposerMenu>
    </Show>
  );
}
