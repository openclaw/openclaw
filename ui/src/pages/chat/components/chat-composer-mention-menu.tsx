import { lazy, Repeat, Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { MenuHeading } from "../../../components/solid/menu-heading.tsx";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { MAX_HUMAN_MENTIONS } from "../../../lib/chat/human-mentions.ts";
import { focusComposerInput } from "../../../lib/composer-input.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { paneDomId } from "./chat-composer-dom.ts";
import {
  mentionPersonStatus,
  type HumanMentionMenu,
  type HumanMentionMenuHost,
} from "./chat-composer-mention-menu-state.ts";
import "../../../styles/chat/mention-menu.css";
import {
  ComposerMenu,
  ComposerMenuLoadingRows,
  renderComposerMenuOption as ComposerMenuOption,
} from "./chat-composer-menu.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

const HumanMentionMenuOptions = lazy(() => import("./chat-composer-mention-menu-options.tsx"), {
  export: "HumanMentionMenuOptions",
});
const PluginMentionMenuOptions = lazy(() => import("./chat-composer-mention-menu-options.tsx"), {
  export: "PluginMentionMenuOptions",
});

registerEnglishCatalog(registerChatComposerEnglish);

export function HumanMentionMenuView(props: { args: [HumanMentionMenu, HumanMentionMenuHost] }) {
  const menu = () => props.args[0];
  const host = () => props.args[1];
  const hasPeopleSection = () => menu().hasDirectory;
  const result = () => {
    const search = menu().state.search;
    return search?.kind === "ready" ? search.result : undefined;
  };
  const plugins = () => {
    const search = menu().state.pluginSearch;
    return menu().state.target?.start === 0 && search?.kind === "ready" ? search.plugins : [];
  };
  const pluginsLoading = () =>
    menu().state.target?.start === 0 && menu().state.pluginSearch?.kind === "loading";
  const hasPluginSection = () => plugins().length > 0;
  const showGroupHeadings = () => hasPeopleSection() && hasPluginSection();
  const limited = () => host().getMentions().length >= MAX_HUMAN_MENTIONS;
  const loading = () => menu().state.search?.kind === "loading";
  const error = () => {
    const search = menu().state.search;
    return search?.kind === "error" ? search.reason : null;
  };
  const wrapNotice = () =>
    !limited() && (error() === "accessDenied" || error() === "profileUnavailable");
  const message = () =>
    !hasPeopleSection()
      ? !pluginsLoading() && !hasPluginSection()
        ? t("chat.mentions.emptyPlugins")
        : null
      : limited()
        ? t("chat.mentions.limit")
        : error()
          ? t(`chat.mentions.${error()}`)
          : !loading() && !result()?.users.length
            ? hasPluginSection()
              ? null
              : t("chat.mentions.empty")
            : null;
  const activeId = () => menu().activeId(host().paneId, host());
  return (
    <Show when={menu().open}>
      <ComposerMenu
        id={paneDomId(host().paneId, "mention-menu-listbox")}
        class={wrapNotice() ? "mention-menu mention-menu--wrap" : "mention-menu"}
        label={t("chat.mentions.menu")}
        trackScroll={false}
        activeId={activeId()}
        revision={[menu().state.search, menu().state.pluginSearch]}
      >
        <Show when={hasPeopleSection() || message()}>
          <div class="slash-menu-group" aria-busy={loading() ? "true" : "false"}>
            <Show
              when={!showGroupHeadings() || message()}
              fallback={
                <div role="presentation">
                  <MenuHeading label={t("chat.mentions.groupPeople")} />
                </div>
              }
            >
              <div role="status">
                <MenuHeading label={message() ?? t("chat.mentions.menu")} />
              </div>
            </Show>
            <Show when={hasPeopleSection()}>
              <Show when={error() === "unavailable" && !limited()}>
                <button
                  type="button"
                  class="btn btn--sm mention-menu__retry"
                  onClick={() => {
                    menu().retry();
                    focusComposerInput(host().getTextarea(), { preventScroll: true });
                  }}
                >
                  {t("common.retry")}
                </button>
              </Show>
              <Show when={!message() && !loading() && (result()?.users.length ?? 0) > 0}>
                <ChatLazyBoundary
                  fallback={
                    <ComposerMenuLoadingRows
                      activeId={activeId()}
                      rows={
                        result()?.users.map((person, index) => ({
                          id: paneDomId(host().paneId, `mention-option-${index}`),
                          name: person.displayName,
                          description: mentionPersonStatus(person),
                          select: () => menu().select(person, host()),
                          hover: () => menu().hover(index, person.profileId),
                        })) ?? []
                      }
                    />
                  }
                  onClose={() => menu().close()}
                >
                  <HumanMentionMenuOptions args={props.args} />
                </ChatLazyBoundary>
              </Show>
              <Show when={!limited() && menu().canInviteNew(host())}>
                <ComposerMenuOption
                  id={paneDomId(host().paneId, "mention-option-invite")}
                  active={activeId() === paneDomId(host().paneId, "mention-option-invite")}
                  select={() => menu().inviteNew(host())}
                  hover={() => menu().hoverInvite(host())}
                  icon={<Icon name="userPlus" />}
                  name={t("chat.mentions.inviteNew")}
                />
              </Show>
              <Show when={!message() && loading()}>
                <Repeat count={3}>
                  {() => (
                    <div class="slash-menu-item mention-menu__loading" aria-hidden="true">
                      <span class="slash-menu-icon">
                        <span class="skeleton mention-menu__avatar" />
                      </span>
                      <span class="skeleton skeleton-line skeleton-line--medium" />
                    </div>
                  )}
                </Repeat>
              </Show>
              <Show when={result()?.truncated}>
                <MenuHeading label={t("chat.mentions.truncated")} />
              </Show>
            </Show>
          </div>
        </Show>
        <Show when={hasPluginSection() || (!hasPeopleSection() && pluginsLoading())}>
          <div class="slash-menu-group" aria-busy={pluginsLoading() ? "true" : "false"}>
            <div role="presentation">
              <MenuHeading label={t("chat.mentions.groupPlugins")} />
            </div>
            <Show when={hasPluginSection()}>
              <ChatLazyBoundary
                fallback={
                  <ComposerMenuLoadingRows
                    activeId={activeId()}
                    rows={plugins().map((plugin, offset) => {
                      const index = menu().pluginBaseIndex(host()) + offset;
                      return {
                        id: paneDomId(host().paneId, `mention-option-${index}`),
                        name: plugin.name,
                        description: `@${plugin.id}`,
                        select: () => menu().selectPlugin(plugin, host()),
                        hover: () => menu().hoverPlugin(index, plugin.id),
                      };
                    })}
                  />
                }
                onClose={() => menu().close()}
              >
                <PluginMentionMenuOptions args={props.args} />
              </ChatLazyBoundary>
            </Show>
            <Show when={!hasPeopleSection() && pluginsLoading()}>
              <Repeat count={3}>
                {() => (
                  <div class="slash-menu-item mention-menu__loading" aria-hidden="true">
                    <span class="slash-menu-icon">
                      <span class="skeleton mention-menu__avatar" />
                    </span>
                    <span class="skeleton skeleton-line skeleton-line--medium" />
                  </div>
                )}
              </Repeat>
            </Show>
          </div>
        </Show>
      </ComposerMenu>
    </Show>
  );
}
