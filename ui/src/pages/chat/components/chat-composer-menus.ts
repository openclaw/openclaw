import type { SlashCommandDef } from "../../../lib/chat/commands.ts";
import { resolveThinkingCommandArgOptionsForSession } from "../../../lib/chat/thinking.ts";
import { paneDomId } from "./chat-composer-dom.ts";
import type { ComposerEmojiMenu } from "./chat-composer-emoji-state.ts";
import type { HumanMentionMenu } from "./chat-composer-mention-menu-state.ts";
import {
  getActiveSkillMenuOptionId,
  getActiveSkillMenuOptionLabel,
  isSkillMenuVisible,
  type SkillMenuState,
} from "./chat-composer-skill-menu-state.ts";
import {
  SLASH_BARE_ACTION_ARG,
  getActiveSlashMenuOptionId,
  getActiveSlashMenuOptionLabel,
  isSlashMenuVisible,
  type SlashMenuState,
} from "./chat-composer-slash-menu-state.ts";
import type { ChatComposerProps } from "./chat-composer-types.ts";

export function resolveChatSlashCommandArgOptions(
  command: SlashCommandDef,
  props: ChatComposerProps,
): string[] {
  if (command.key !== "think") {
    const argOptions = command.argOptions ?? [];
    if (command.key === "usage" && argOptions.length > 0) {
      // Expose the bare usage card as an explicit menu action instead of
      // relying on an unhighlighted Enter (#214290).
      return [SLASH_BARE_ACTION_ARG, ...argOptions];
    }
    return argOptions;
  }
  if (props.modelSwitching) {
    return [];
  }
  return resolveThinkingCommandArgOptionsForSession(
    props.selectedSession,
    props.sessions?.defaults,
    props.modelCatalog,
  );
}

/** Hosts own admission; both editors expose the same active suggestion to assistive technology. */
export function resolveComposerMenus(
  paneId: string,
  commandsVisible: boolean,
  skill: SkillMenuState,
  slash: SlashMenuState,
  mention: HumanMentionMenu,
  emoji: ComposerEmojiMenu,
) {
  const skillMenuVisible = commandsVisible && isSkillMenuVisible(skill);
  const slashMenuVisible = commandsVisible && isSlashMenuVisible(slash);
  const inlineMenu = emoji.open ? emoji : mention.open ? mention : null;
  return {
    skillMenuVisible,
    slashMenuVisible,
    mentionMenuVisible: mention.open,
    menuVisible: skillMenuVisible || slashMenuVisible || mention.open || emoji.open,
    activeMenuOptionId: inlineMenu
      ? inlineMenu.activeId(paneId)
      : skillMenuVisible
        ? getActiveSkillMenuOptionId(skill, paneId)
        : getActiveSlashMenuOptionId(slash, paneId),
    activeMenuOptionLabel: inlineMenu
      ? inlineMenu.activeLabel()
      : skillMenuVisible
        ? getActiveSkillMenuOptionLabel(skill)
        : getActiveSlashMenuOptionLabel(slash),
    menuListboxId: paneDomId(
      paneId,
      emoji.open
        ? "emoji-menu-listbox"
        : mention.open
          ? "mention-menu-listbox"
          : skillMenuVisible
            ? "skill-menu-listbox"
            : "slash-menu-listbox",
    ),
  };
}
