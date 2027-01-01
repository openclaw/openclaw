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
  applied: { before: ComposerMentionSnapshot; after: ComposerMentionSnapshot }[];
  redo: ComposerMentionSnapshot[];
};

function pastedLinkHistory(
  paste: NativeComposerPaste,
  value: string,
  links: ReturnType<typeof webLinkDecorations>,
) {
  for (const [index, { before, after }] of paste.applied.entries()) {
    const pastedLinks = after.value === value ? links : webLinkDecorations(after.value);
    const start = before.selection.start;
    const end = after.selection.start;
    let eligible = false;
    pastedLinks?.ranges.between(start, end, (from, to) => {
      if (from < end && to > start) {
        eligible = true;
        return false;
      }
      return undefined;
    });
    if (eligible) {
      let first = index;
      while (
        first > 0 &&
        paste.applied[first - 1]!.after.value === paste.applied[first]!.before.value
      ) {
        first--;
      }
      const origin = paste.applied[first]!;
      const steps = [origin.after];
      for (const next of paste.applied.slice(first + 1)) {
        if (steps.at(-1)?.value === next.before.value) {
          steps.pop();
        }
        steps.push(next.before, next.after);
      }
      return { ...origin.before, steps, redo: paste.redo.toReversed() };
    }
  }
  return undefined;
}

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
  const editingAt =
    editing?.value === input.value
      ? nativeHistory?.value === input.value
        ? nativeHistory.selection.start
        : input.selectionStart
      : undefined;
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
    return undefined;
  }
  const pasteHistory = paste && pastedLinkHistory(paste, input.value, links);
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
  if (links?.editing) {
    editor.view.dispatch({ userEvent: "select.webLink" });
  }
  return editor;
}
