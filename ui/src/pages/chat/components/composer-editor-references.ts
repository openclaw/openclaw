import type { ApplicationContext } from "../../../app/context-types.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import { readHumanMentions } from "../../../lib/chat/human-mentions.ts";
import {
  mountMentionComposerEditor,
  type ComposerMentionSnapshot,
} from "./composer-editor-mentions.tsx";
import { composerSessionExtension, sessionLinkDecorations } from "./composer-editor-sessions.ts";
import { composerSkillExtension, readComposerSkillChips } from "./composer-editor-skills.ts";
import { composerWebLinkExtension, webLinkDecorations } from "./composer-editor-web-links.ts";

export type NativeComposerEdit = { kind: "type" | "delete"; value: string };

export function mountReferenceComposerEditor(
  input: HTMLTextAreaElement,
  mentions: () => readonly HumanMention[],
  application?: ApplicationContext,
  nativeHistory?: ComposerMentionSnapshot,
  avatarUrls?: ReadonlyMap<string, string>,
  reason?: "transfer" | "completion",
  editing?: NativeComposerEdit,
  previousInput?: ComposerMentionSnapshot,
) {
  const people = readHumanMentions(input.value, mentions()) ?? [];
  const editingAt = editing?.value === input.value ? input.selectionStart : undefined;
  if (
    !reason &&
    !people.length &&
    !readComposerSkillChips(input.value, editing?.kind === "type" ? editingAt : undefined).length &&
    !sessionLinkDecorations(input.value, application?.basePath ?? "")?.size &&
    !webLinkDecorations(input.value, editingAt)?.ranges.size
  ) {
    return undefined;
  }
  return mountMentionComposerEditor(
    input,
    mentions,
    application,
    reason === "transfer"
      ? undefined
      : nativeHistory?.value === input.value && !people.length
        ? previousInput
        : nativeHistory,
    avatarUrls,
    [
      composerSkillExtension(input),
      composerSessionExtension(input, application?.basePath ?? ""),
      composerWebLinkExtension,
    ],
  );
}
