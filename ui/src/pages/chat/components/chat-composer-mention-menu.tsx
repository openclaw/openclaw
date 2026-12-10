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
const AgentMentionMenuOptions = lazy(() => import("./chat-composer-mention-menu-options.tsx"), {
  export: "AgentMentionMenuOptions",
});

registerEnglishCatalog(registerChatComposerEnglish);

export function HumanMentionMenuView(props: { args: [HumanMentionMenu, HumanMentionMenuHost] }) {
  const menu = () => props.args[0];
  const host = () => props.args[1];
  const result = () => {
    const search = menu().state.search;
    return search?.kind === "ready" ? search.result : undefined;
  };
  const limited = () => host().getMentions().length >= MAX_HUMAN_MENTIONS;
  const loading = () => menu().state.search?.kind === "loading";
  const error = () => {
    const search = menu().state.search;
    return search?.kind === "error" ? search.reason : null;
  };
  const wrapNotice = () =>
    !limited() && (error() === "accessDenied" || error() === "profileUnavailable");
  const message = () =>
    !menu().hasPeople()
      ? null
      : limited()
        ? t("chat.mentions.limit")
        : error()
          ? t(`chat.mentions.${error()}`)
          : !loading() && !result()?.users.length
            ? t("chat.mentions.empty")
            : null;
  return (
    <Show when={menu().open}>
      <ComposerMenu
        id={paneDomId(host().paneId, "mention-menu-listbox")}
        class={wrapNotice() ? "mention-menu mention-menu--wrap" : "mention-menu"}
        label={t("chat.mentions.menu")}
        trackScroll={false}
        activeId={menu().activeId(host().paneId, host())}
        revision={menu().state.search}
      >
        <Show when={menu().hasPeople()}>
          <div class="slash-menu-group" aria-busy={loading() ? "true" : "false"}>
            <div role="status">
              <MenuHeading label={message() ?? t("chat.mentions.menu")} />
            </div>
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
            <Show when={!message() && !loading()}>
              <ChatLazyBoundary
                fallback={
                  <ComposerMenuLoadingRows
                    activeId={menu().activeId(host().paneId, host())}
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
                active={
                  menu().activeId(host().paneId, host()) ===
                  paneDomId(host().paneId, "mention-option-invite")
                }
                select={() => menu().inviteNew(host())}
                hover={() => menu().hoverInvite()}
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
          </div>
        </Show>
        <Show when={menu().state.agents.length > 0}>
          <div class="slash-menu-group">
            <div role="presentation">
              <MenuHeading label={t("chat.mentions.groupAgents")} />
            </div>
            <ChatLazyBoundary
              fallback={
                <ComposerMenuLoadingRows
                  activeId={menu().activeId(host().paneId, host())}
                  rows={menu().state.agents.map((agent, index) => ({
                    id: paneDomId(host().paneId, `mention-agent-${index}`),
                    name: agent.name,
                    description: `@${agent.id}`,
                    select: () => menu().selectAgent(agent, host()),
                    hover: () => menu().hoverAgent(index, host()),
                  }))}
                />
              }
              onClose={() => menu().close()}
            >
              <AgentMentionMenuOptions args={props.args} />
            </ChatLazyBoundary>
          </div>
        </Show>
      </ComposerMenu>
    </Show>
  );
}
