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
type NativeComposerStep = {
  inputType: string;
  before: ComposerMentionSnapshot;
  after: ComposerMentionSnapshot;
};
export type NativeComposerHistory = {
  applied: NativeComposerStep[];
  redo: NativeComposerStep[];
};

function nativeDraftHistory(
  paste: NativeComposerHistory,
  current: ComposerMentionSnapshot,
  links: ReturnType<typeof webLinkDecorations>,
  editOrigin: ComposerMentionSnapshot | undefined,
  beforeCompletion: ComposerMentionSnapshot | undefined,
) {
  const { value } = current;
  const origin = paste.applied[0];
  if (!origin) {
    const restored = paste.redo.at(-1)?.before;
    return restored?.value === value ? { ...restored, redo: paste.redo.toReversed() } : undefined;
  }
  const pastedLink = paste.applied.some(({ inputType, before, after }) => {
    if (inputType !== "insertFromPaste") {
      return false;
    }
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
    return eligible;
  });
  const steps = [origin.after];
  for (const next of paste.applied.slice(1)) {
    if (steps.at(-1)?.value === next.before.value) {
      steps.pop();
    }
    steps.push(next.before, next.after);
  }
  if (editOrigin && editOrigin.value === steps.at(-1)?.value) {
    steps[steps.length - 1] = editOrigin;
  }
  if (editOrigin && !pastedLink && !paste.redo.length) {
    for (const snapshot of [editOrigin, beforeCompletion]) {
      if (snapshot && snapshot.value !== steps.at(-1)?.value) {
        steps.push(snapshot);
      }
    }
  }
  if (steps.at(-1)?.value !== value) {
    steps.push(current);
  }
  return { ...origin.before, steps, redo: paste.redo.toReversed() };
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
  paste?: NativeComposerHistory,
  editOrigin?: ComposerMentionSnapshot,
) {
  const people = readHumanMentions(input.value, mentions()) ?? [];
  const editingAt = editing?.value === input.value ? input.selectionStart : undefined;
  const links = webLinkDecorations(
    input.value,
    editingAt !== undefined && nativeHistory?.value === input.value
      ? nativeHistory.selection.start
      : editingAt,
  );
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
  const boundary = previousInput?.selection.start;
  const beforeCompletion =
    editing?.kind === "type" &&
    boundary !== undefined &&
    /\s/u.test(input.value[boundary] ?? "") &&
    links?.ranges.iter(boundary).to === boundary
      ? previousInput
      : undefined;
  const editHistory = (current: ComposerMentionSnapshot) => {
    if (paste) {
      const recorded = nativeDraftHistory(paste, current, links, editOrigin, beforeCompletion);
      if (recorded) {
        return recorded;
      }
    }
    if (!links?.ranges.size || !editOrigin) {
      return undefined;
    }
    if (editing?.kind === "delete") {
      return { ...editOrigin, steps: [current] };
    }
    return beforeCompletion && editOrigin.value !== beforeCompletion.value
      ? { ...editOrigin, steps: [beforeCompletion, current] }
      : editOrigin;
  };
  const editor = mountMentionComposerEditor(
    input,
    mentions,
    application,
    reason === "transfer"
      ? undefined
      : nativeHistory?.value === input.value && !people.length
        ? (editHistory(nativeHistory) ?? previousInput)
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
