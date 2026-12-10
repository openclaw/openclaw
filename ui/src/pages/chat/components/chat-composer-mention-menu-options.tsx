import { For, Show } from "solid-js";
import PluginArtwork from "../../../components/plugin-artwork.tsx";
import { PluginArtTile } from "../../plugins/presentation.tsx";
import { ChatAuthorAvatar } from "./chat-author-avatar.ts";
import { paneDomId } from "./chat-composer-dom.ts";
import {
  mentionPersonStatus,
  type HumanMentionMenu,
  type HumanMentionMenuHost,
} from "./chat-composer-mention-menu-state.ts";
import { renderComposerMenuOption as ComposerMenuOption } from "./chat-composer-menu.tsx";

export function HumanMentionMenuOptions(props: { args: [HumanMentionMenu, HumanMentionMenuHost] }) {
  const menu = () => props.args[0];
  const host = () => props.args[1];
  const result = () => {
    const search = menu().state.search;
    return search?.kind === "ready" ? search.result : undefined;
  };
  return (
    <For each={result()?.users}>
      {(person, index) => (
        <ComposerMenuOption
          id={paneDomId(host().paneId, `mention-option-${index()}`)}
          active={index() === menu().state.index}
          select={() => menu().select(person, host())}
          hover={() => menu().hover(index(), person.profileId)}
          icon={
            <ChatAuthorAvatar
              sender={{
                id: person.profileId,
                name: person.displayName,
                identity: { type: "profile", id: person.profileId },
                profileAvatarUrl: person.avatarUrl,
              }}
            />
          }
          iconHidden={true}
          name={person.displayName}
          description={mentionPersonStatus(person) ?? null}
        />
      )}
    </For>
  );
}

export function PluginMentionMenuOptions(props: {
  args: [HumanMentionMenu, HumanMentionMenuHost];
}) {
  const menu = () => props.args[0];
  const host = () => props.args[1];
  const plugins = () => {
    const search = menu().state.pluginSearch;
    return menu().state.target?.start === 0 && search?.kind === "ready" ? search.plugins : [];
  };
  const baseIndex = () => menu().pluginBaseIndex(host());
  return (
    <For each={plugins()}>
      {(plugin, offset) => {
        const optionIndex = () => baseIndex() + offset();
        const fallback = () => <PluginArtTile slug={plugin.id} name={plugin.name} />;
        return (
          <ComposerMenuOption
            id={paneDomId(host().paneId, `mention-option-${optionIndex()}`)}
            active={optionIndex() === menu().state.index}
            select={() => menu().selectPlugin(plugin, host())}
            hover={() => menu().hoverPlugin(optionIndex(), plugin.id)}
            icon={
              <Show when={plugin.hasIcon !== false} fallback={fallback()}>
                <PluginArtwork
                  pluginId={plugin.id}
                  fallback={fallback()}
                  class="mention-menu__plugin-icon"
                />
              </Show>
            }
            iconHidden={true}
            name={plugin.name}
            description={`@${plugin.id}`}
          />
        );
      }}
    </For>
  );
}
