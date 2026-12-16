import type { ApplicationContext } from "../../../app/context-types.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import type { SlashCommandDef } from "../../../lib/chat/commands.ts";
import { readHumanMentions } from "../../../lib/chat/human-mentions.ts";
import { readComposerSkillReferences } from "../../../lib/chat/skill-references.ts";
import {
  mountMentionComposerEditor,
  type ComposerMentionSnapshot,
} from "./composer-editor-mentions.tsx";
import { composerSessionExtension, sessionLinkDecorations } from "./composer-editor-sessions.ts";
import { composerSkillExtension } from "./composer-editor-skills.ts";

export function mountReferenceComposerEditor(
  input: HTMLTextAreaElement,
  mentions: () => readonly HumanMention[],
  application?: ApplicationContext,
  nativeHistory?: ComposerMentionSnapshot,
  avatarUrls?: ReadonlyMap<string, string>,
  forTransfer = false,
  editingValue?: string,
  previousInput?: ComposerMentionSnapshot,
  getCommands?: () => readonly SlashCommandDef[],
) {
  const people = readHumanMentions(input.value, mentions()) ?? [];
  const editingAt = editingValue === input.value ? input.selectionStart : undefined;
  if (
    !forTransfer &&
    !people.length &&
    !readComposerSkillReferences(input.value, editingAt, getCommands?.()).length &&
    !sessionLinkDecorations(input.value, application?.basePath ?? "")?.size
  ) {
    return undefined;
  }
  const skills = composerSkillExtension(input, getCommands);
  return mountMentionComposerEditor(
    input,
    mentions,
    application,
    forTransfer
      ? undefined
      : nativeHistory?.value === input.value && !people.length
        ? previousInput
        : nativeHistory,
    avatarUrls,
    {
      extensions: [skills.extensions, composerSessionExtension(input, application?.basePath ?? "")],
      sync: skills.sync,
    },
  );
}
