import type { ApplicationContext } from "../../../app/context-types.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import { readHumanMentions } from "../../../lib/chat/human-mentions.ts";
import { readComposerSkillReferences } from "../../../lib/chat/skill-references.ts";
import {
  mountMentionComposerEditor,
  type ComposerMentionSnapshot,
} from "./composer-editor-mentions.tsx";
import { composerSessionExtension, sessionLinkDecorations } from "./composer-editor-sessions.ts";
import { composerSkillExtension } from "./composer-editor-skills.ts";
import {
  composerWebLinkExtension,
  orderedWebLinkFilter,
  webLinkDecorations,
} from "./composer-editor-web-links.ts";

export type NativeComposerEdit = {
  inputType: string;
  value: string;
  origin: ComposerMentionSnapshot | undefined;
  end: number;
};
export type NativeComposerStep = {
  revertedType?: string;
  inputType: string;
  before: ComposerMentionSnapshot;
  after: ComposerMentionSnapshot;
};
type NativeComposerHistory = {
  applied: NativeComposerStep[];
  redo: NativeComposerStep[];
};

function recordUndo({ applied, redo }: NativeComposerHistory, reverted: NativeComposerStep) {
  const last = applied.at(-1);
  const restored = reverted.before.value;
  const boundary = applied.findLastIndex(
    ({ before, after }) => before.value === restored || after.value === restored,
  );
  if (boundary >= 0) {
    applied.length = applied[boundary]?.after.value === restored ? boundary + 1 : boundary;
  } else if (last?.after.value === reverted.after.value) {
    applied.pop();
  }
  redo.push(
    last?.before.value === restored && last.after.value === reverted.after.value ? last : reverted,
  );
}

function replayJournal(
  journal: readonly NativeComposerStep[],
  editOrigin?: ComposerMentionSnapshot,
) {
  const history: NativeComposerHistory = { applied: [], redo: [] };
  const { applied, redo } = history;
  for (const step of journal) {
    const { before, after, inputType } = step;
    if (inputType === "historyUndo") {
      recordUndo(history, {
        before: after,
        after: before,
        inputType: step.revertedType ?? inputType,
      });
      continue;
    }
    if (inputType === "historyRedo") {
      const next = redo.pop();
      applied.push(
        next?.before.value === before.value && next.after.value === after.value ? next : step,
      );
      continue;
    }
    redo.length = 0;
    const last = applied.at(-1);
    if (
      inputType === "deleteContentBackward" &&
      before.selection.start === before.selection.end &&
      last?.inputType === "insertText" &&
      last.after.selection.start === before.selection.start &&
      last.after.value === before.value &&
      last.before.value === after.value
    ) {
      applied.pop();
    } else {
      applied.push(step);
    }
  }
  if (editOrigin) {
    redo.length = 0;
  }
  return history;
}

function completedFromPaste(
  applied: readonly NativeComposerStep[],
  start: number,
  editOrigin: ComposerMentionSnapshot,
  beforeCompletion: ComposerMentionSnapshot,
) {
  let position = start;
  const typing = { before: editOrigin, after: beforeCompletion, inputType: "insertText" };
  for (const { before, after, inputType } of [typing, ...applied.toReversed()]) {
    if (position >= after.selection.start) {
      position += before.value.length - after.value.length;
    } else if (position >= before.selection.start) {
      if (inputType !== "insertFromPaste") {
        return false;
      }
      const pasted = webLinkDecorations(after.value)?.ranges.iter(position);
      return pasted?.value != null && pasted.from === position;
    }
  }
  return false;
}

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
  const pastedLink =
    beforeCompletion &&
    editOrigin &&
    links &&
    completedFromPaste(
      paste.applied,
      links.ranges.iter(beforeCompletion.selection.start).from,
      editOrigin,
      beforeCompletion,
    );
  const steps: ComposerMentionSnapshot[] = [];
  function append(snapshot: ComposerMentionSnapshot) {
    const previous = steps.at(-1);
    if (previous?.value === snapshot.value) {
      steps[steps.length - 1] = {
        ...snapshot,
        userEvent: snapshot.userEvent ?? previous.userEvent,
      };
    } else {
      steps.push(snapshot);
    }
  }
  for (const step of paste.applied) {
    if (steps.length) {
      append(step.before);
    }
    append(
      step.inputType === "insertText" || step.inputType.startsWith("delete")
        ? { ...step.after, userEvent: "input.type" }
        : step.after,
    );
  }
  if (editOrigin && !pastedLink && !paste.redo.length) {
    append(editOrigin);
    if (beforeCompletion) {
      append(beforeCompletion);
    }
  } else if (editOrigin && editOrigin.value === steps.at(-1)?.value) {
    append(editOrigin);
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
  journal?: readonly NativeComposerStep[],
) {
  const editOrigin = editing?.origin;
  const people = readHumanMentions(input.value, mentions()) ?? [];
  const editingAt = editing?.value === input.value ? input.selectionStart : undefined;
  const links = webLinkDecorations(
    input.value,
    editingAt !== undefined && nativeHistory?.value === input.value
      ? nativeHistory.selection.start
      : editingAt,
  );
  const outsideWebLinks = orderedWebLinkFilter(links);
  if (
    !reason &&
    !people.length &&
    !links?.ranges.size &&
    !readComposerSkillReferences(
      input.value,
      editing?.inputType === "insertText" ? editingAt : undefined,
    ).some(({ start, end }) => outsideWebLinks(start, end)) &&
    !sessionLinkDecorations(input.value, application?.basePath ?? "")?.size
  ) {
    return undefined;
  }
  const boundary = previousInput?.selection.start;
  const beforeCompletion =
    editing?.inputType === "insertText" &&
    previousInput &&
    boundary !== undefined &&
    /\s/u.test(input.value[boundary] ?? "") &&
    links?.ranges.iter(boundary).to === boundary
      ? { ...previousInput, userEvent: "input.type" as const }
      : undefined;
  const editHistory = (current: ComposerMentionSnapshot) => {
    if (journal?.length) {
      const recorded = nativeDraftHistory(
        replayJournal(journal, editOrigin),
        current,
        links,
        editOrigin,
        beforeCompletion,
      );
      if (recorded) {
        return recorded;
      }
    }
    if (!links?.ranges.size || !editOrigin) {
      return undefined;
    }
    if (editing?.inputType.startsWith("delete")) {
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
      : nativeHistory?.value === input.value && (!people.length || journal?.length)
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
