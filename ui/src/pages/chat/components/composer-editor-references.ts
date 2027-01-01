import type { ApplicationContext } from "../../../app/context-types.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import { readHumanMentions } from "../../../lib/chat/human-mentions.ts";
import {
  mountMentionComposerEditor,
  type ComposerMentionSnapshot,
} from "./composer-editor-mentions.tsx";
import { composerSessionExtension, sessionLinkDecorations } from "./composer-editor-sessions.ts";
import { composerSkillExtension, readComposerSkillChips } from "./composer-editor-skills.ts";
import {
  composerWebLinkExtension,
  outsideWebLinks,
  webLinkDecorations,
} from "./composer-editor-web-links.ts";

export type NativeComposerEdit = { kind: "type" | "delete"; value: string };
export type NativeComposerPaste = {
  before: ComposerMentionSnapshot;
  steps: [ComposerMentionSnapshot, ...ComposerMentionSnapshot[]];
};

export function mountReferenceComposerEditor(
  input: HTMLTextAreaElement,
  mentions: () => readonly HumanMention[],
  application?: ApplicationContext,
  nativeHistory?: ComposerMentionSnapshot,
  avatarUrls?: ReadonlyMap<string, string>,
  reason?: "transfer" | "completion",
  editing?: NativeComposerEdit,
  previousInput?: ComposerMentionSnapshot,
  paste?: NativeComposerPaste,
) {
  const people = readHumanMentions(input.value, mentions()) ?? [];
  const editingAt = editing?.value === input.value ? input.selectionStart : undefined;
  const links = webLinkDecorations(input.value, editingAt);
  if (
    !reason &&
    !people.length &&
    !links?.ranges.size &&
    !readComposerSkillChips(input.value, editing?.kind === "type" ? editingAt : undefined).some(
      ({ start, end }) => outsideWebLinks(links, start, end),
    ) &&
    !sessionLinkDecorations(input.value, application?.basePath ?? "")?.size
  ) {
    return { editor: undefined, pasteOrigin: links?.editing ? paste : undefined };
  }
  const after = paste?.steps[0];
  const pastedLinks =
    after && after.value !== input.value ? webLinkDecorations(after.value) : links;
  const pasteHistory =
    paste &&
    after &&
    !outsideWebLinks(pastedLinks, paste.before.selection.start, after.selection.start)
      ? { ...paste.before, steps: paste.steps }
      : undefined;
  const editor = mountMentionComposerEditor(
    input,
    mentions,
    application,
    reason === "transfer"
      ? undefined
      : nativeHistory?.value === input.value && !people.length
        ? (pasteHistory ?? previousInput)
        : nativeHistory,
    avatarUrls,
    [
      composerSkillExtension(input),
      composerSessionExtension(input, application?.basePath ?? ""),
      composerWebLinkExtension,
    ],
  );
  return { editor, pasteOrigin: undefined };
}
