import { createMemo, For } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { getSkillDisplayName, getSlashCommandDescription } from "../../../lib/chat/commands.ts";
import { ComposerContent } from "./chat-composer-content.tsx";
import {
  type ComposerCommandRow,
  renderComposerMenuOption as ComposerMenuOption,
} from "./chat-composer-menu.tsx";
import {
  skillOptionId,
  type SkillMenu as SkillMenuState,
  type SkillMenuHost,
} from "./chat-composer-skill-menu-state.ts";
import { renderSlashMatchedName } from "./chat-composer-slash-menu-dom.tsx";

export function SkillMenuOptions(props: {
  menu: SkillMenuState;
  host: SkillMenuHost;
  items: ComposerCommandRow[];
}) {
  const state = () => props.menu.state;
  const query = createMemo(() => state().skillMenuTarget?.query ?? "");
  return (
    <For each={props.items} keyed={(entry) => entry.command.name}>
      {(entry) => (
        <ComposerMenuOption
          id={skillOptionId(props.host.paneId, entry().command)}
          position={entry()}
          active={entry().index === state().skillMenuIndex}
          select={() => props.menu.select(entry().command, props.host)}
          hover={() => props.menu.hover(entry().index)}
          icon={
            <ComposerContent>
              <Icon name="sparkles" />
            </ComposerContent>
          }
          name={renderSlashMatchedName(getSkillDisplayName(entry().command), query())}
          description={getSlashCommandDescription(entry().command)}
        />
      )}
    </For>
  );
}
