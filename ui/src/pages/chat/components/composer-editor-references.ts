import type { ApplicationContext } from "../../../app/context-types.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import { readHumanMentions } from "../../../lib/chat/human-mentions.ts";
import {
  mountMentionComposerEditor,
  type ComposerMentionSnapshot,
} from "./composer-editor-mentions.tsx";
import { composerSessionExtension, sessionLinkDecorations } from "./composer-editor-sessions.ts";
import { composerSkillExtension, readComposerSkillChips } from "./composer-editor-skills.ts";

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

function nativeDraftHistory(
  paste: NativeComposerHistory,
  current: ComposerMentionSnapshot,
  editOrigin: ComposerMentionSnapshot | undefined,
) {
  const { value } = current;
  const origin = paste.applied[0];
  if (!origin) {
    const restored = paste.redo.at(-1)?.before;
    return restored?.value === value ? { ...restored, redo: paste.redo.toReversed() } : undefined;
  }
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
  if (editOrigin && (!paste.redo.length || editOrigin.value === steps.at(-1)?.value)) {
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
  const editOrigin = editing?.value === input.value ? editing.origin : undefined;
  const people = readHumanMentions(input.value, mentions()) ?? [];
  const editingAt =
    editing?.inputType === "insertText" && editing.value === input.value
      ? input.selectionStart
      : undefined;
  if (
    !reason &&
    !people.length &&
    !readComposerSkillChips(input.value, editingAt).length &&
    !sessionLinkDecorations(input.value, application?.basePath ?? "")?.size
  ) {
    return undefined;
  }
  let history = nativeHistory;
  if (reason === "transfer") {
    history = undefined;
  } else if (nativeHistory?.value === input.value && (!people.length || journal?.length)) {
    const recorded = journal?.length
      ? nativeDraftHistory(replayJournal(journal, editOrigin), nativeHistory, editOrigin)
      : undefined;
    const typing =
      editing?.end === input.selectionStart && input.selectionStart === input.selectionEnd;
    history = recorded ?? (typing ? editOrigin : undefined) ?? previousInput;
  }
  return mountMentionComposerEditor(input, mentions, application, history, avatarUrls, [
    composerSkillExtension(input),
    composerSessionExtension(input, application?.basePath ?? ""),
  ]);
}
