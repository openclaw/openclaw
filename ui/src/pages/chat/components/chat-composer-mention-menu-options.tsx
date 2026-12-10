import { For } from "solid-js";
import { AgentIdentityAvatar } from "../../../components/solid/identity-avatar.tsx";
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

export function AgentMentionMenuOptions(props: { args: [HumanMentionMenu, HumanMentionMenuHost] }) {
  const menu = () => props.args[0];
  const host = () => props.args[1];
  return (
    <For each={menu().state.agents}>
      {(agent, index) => (
        <ComposerMenuOption
          id={paneDomId(host().paneId, `mention-agent-${index()}`)}
          active={menu().state.index === menu().agentBase(host()) + index()}
          select={() => menu().selectAgent(agent, host())}
          hover={() => menu().hoverAgent(index(), host())}
          icon={
            <AgentIdentityAvatar
              agent={{
                id: agent.id,
                name: agent.name,
                avatar: agent.image,
                textAvatar: agent.textAvatar,
              }}
              class="mention-menu__agent-avatar"
            />
          }
          iconHidden={true}
          name={agent.name}
          description={`@${agent.id}`}
        />
      )}
    </For>
  );
}
