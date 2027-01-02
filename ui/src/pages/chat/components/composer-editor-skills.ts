import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { createIconElement } from "../../../components/markdown-icon.ts";
import { getSkillDisplayName, SLASH_COMMANDS } from "../../../lib/chat/commands.ts";
import { skillOutsideWebAddresses } from "../../../lib/chat/skill-reference-token.ts";
import {
  readComposerSkillReferences,
  subscribeSlashCommands,
  type ComposerSkillReference,
} from "../../../lib/chat/skill-references.ts";
import { composerAtomicEditing } from "./composer-editor-atomic.ts";
import "../../../styles/chat/composer-skill-reference.css";

class SkillChip extends WidgetType {
  constructor(
    readonly name: string,
    readonly label: string,
  ) {
    super();
  }
  override eq(other: SkillChip) {
    return this.name === other.name && this.label === other.label;
  }
  toDOM() {
    const node = document.createElement("span");
    node.className = "chat-composer-skill";
    node.dataset.skillName = this.name;
    node.append(createIconElement("sparkles", node.ownerDocument), this.label);
    return node;
  }
  override ignoreEvent() {
    return false;
  }
}

const noSkillDecorations = {
  ranges: Decoration.none,
  editing: undefined,
  hasSkillSyntax: false,
  plain: true,
  images: false,
  webProse: undefined,
  firstContent: -1,
  leadingEnd: -1,
  maxCommandNameLength: 0,
};

export function readComposerSkillChips(
  value: string,
  editingAt?: number,
): ComposerSkillReference[] {
  const leading = /^\s*\/(s_[a-z0-9_]{1,9}_[a-f0-9]{20})(?=\s|$)/u.exec(value);
  const start = value.search(/\S/u);
  const end = leading?.[0].length ?? -1;
  const command = leading
    ? SLASH_COMMANDS.find(
        (entry) =>
          entry.name === leading[1] && entry.source === "skill" && entry.skillReferenceable,
      )
    : undefined;
  if (command && (editingAt === undefined || editingAt <= start || editingAt > end)) {
    return [{ start, end, name: command.name, label: getSkillDisplayName(command) }];
  }
  const skills = readComposerSkillReferences(value, editingAt);
  return skills.length ? skills.filter(skillOutsideWebAddresses(value)) : skills;
}

function proseEdges(text: string) {
  if (!text.includes("$") || !text.includes("//")) {
    return undefined;
  }
  const first = text.search(/[^a-zA-Z0-9 ]/u);
  let last = text.length;
  while (last && /[a-zA-Z0-9 ]/u.test(text[last - 1]!)) {
    last--;
  }
  const space = text.indexOf(" ", last);
  return {
    prefixEnd: /^[a-zA-Z]/u.test(text) ? text.lastIndexOf(" ", first) : -1,
    suffixStart: space < 0 || text.includes("]:") ? text.length + 1 : space + 1,
  };
}

function decorations(value: string, editingAt?: number, maxCommandNameLength?: number) {
  if (!value.includes("$") && !value.includes("/")) {
    return noSkillDecorations;
  }
  const firstContent = value.search(/\S/u);
  const leadingEnd = /^\s*\/\S*/u.exec(value)?.[0].length ?? -1;
  let editing: ComposerSkillReference | undefined;
  const ranges = Decoration.set(
    readComposerSkillChips(value).flatMap((reference) => {
      const { start, end, name, label } = reference;
      if (editingAt !== undefined && start < editingAt && editingAt <= end) {
        editing = reference;
        return [];
      }
      return [Decoration.replace({ widget: new SkillChip(name, label) }).range(start, end)];
    }),
  );
  return {
    ranges,
    editing,
    hasSkillSyntax: true,
    plain: !/[`~\t]| {4}/u.test(value),
    images: value.includes("!["),
    webProse: proseEdges(value),
    firstContent,
    leadingEnd,
    maxCommandNameLength:
      maxCommandNameLength ??
      SLASH_COMMANDS.reduce((max, command) => Math.max(max, command.name.length), 0),
  };
}

const skillCatalogChanged = StateEffect.define<number | undefined>();

const skillDecorations = StateField.define<ReturnType<typeof decorations>>({
  create: (state) => decorations(state.doc.toString()),
  update(value, transaction) {
    const refreshed = transaction.effects.find((effect) => effect.is(skillCatalogChanged));
    if (refreshed) {
      if (!value.hasSkillSyntax && !transaction.docChanged) {
        return value;
      }
      return decorations(transaction.newDoc.toString(), refreshed.value ?? value.editing?.end);
    }
    if (!transaction.docChanged) {
      const editing = value.editing;
      const head = transaction.newSelection.main.head;
      if (editing && transaction.selection && (head <= editing.start || head > editing.end)) {
        return {
          ...value,
          editing: undefined,
          ranges: value.ranges.update({
            add: [
              Decoration.replace({ widget: new SkillChip(editing.name, editing.label) }).range(
                editing.start,
                editing.end,
              ),
            ],
            sort: true,
          }),
        };
      }
      return value;
    }
    if (value.leadingEnd >= 0) {
      let commandChanged = false;
      transaction.changes.iterChangedRanges((from) => {
        commandChanged ||= from <= value.leadingEnd;
      });
      return commandChanged
        ? decorations(
            transaction.newDoc.toString(),
            transaction.isUserEvent("input.type")
              ? transaction.state.selection.main.head
              : undefined,
          )
        : value;
    }
    if (!value.hasSkillSyntax) {
      let hasSkillSyntax = false;
      transaction.changes.iterChanges((_from, _to, _newFrom, _newTo, inserted) => {
        hasSkillSyntax ||= /[$/]/u.test(inserted.toString());
      });
      if (!hasSkillSyntax) {
        return value;
      }
    }
    let reparse = value.images || value.editing !== undefined;
    let webProse = value.webProse;
    transaction.changes.iterChanges((from, to, newFrom, newTo, inserted) => {
      if (reparse) {
        return;
      }
      const doc = transaction.startState.doc;
      const removed = doc.sliceString(from, to);
      const added = inserted.toString();
      if (webProse) {
        if (
          from !== to ||
          !/^[a-zA-Z0-9 ]+$/u.test(added) ||
          transaction.newDoc.length !== doc.length + added.length
        ) {
          reparse = true;
          return;
        }
        if (from <= webProse.prefixEnd && (from > 0 || /^[a-zA-Z]/u.test(added))) {
          webProse = {
            prefixEnd: webProse.prefixEnd + added.length,
            suffixStart: webProse.suffixStart + added.length,
          };
        } else if (from < webProse.suffixStart) {
          reparse = true;
          return;
        }
      }
      const line = !value.plain ? doc.lineAt(from) : undefined;
      reparse =
        from <= value.firstContent ||
        /[$/`~\t\\[\]!|]/u.test(removed + added) ||
        (line !== undefined &&
          (from <= line.from + 4 ||
            /^[ \t]/u.test(line.text) ||
            /^ {0,3}(?:[\d>#*+_=:-]|`{3,}|~{3,})/u.test(line.text) ||
            /[\r\n]/u.test(removed + added))) ||
        /[$/`~\\[\]!|]/u.test(
          doc.sliceString(Math.max(0, from - 1), from) + doc.sliceString(to, to + 1),
        ) ||
        / {4}/u.test(transaction.newDoc.sliceString(Math.max(0, newFrom - 3), newTo + 3));
      if (!reparse) {
        const start = Math.max(0, from - value.maxCommandNameLength - 2);
        const prefix = doc.sliceString(start, from);
        const boundary = /[^-a-zA-Z0-9_:][-a-zA-Z0-9_:]*$/u.exec(prefix);
        reparse = boundary
          ? boundary[0].startsWith("$")
          : start > 0 && !/[^:]/u.test(prefix.slice(value.maxCommandNameLength));
      }
    });
    if (!reparse) {
      return { ...value, webProse, ranges: value.ranges.map(transaction.changes) };
    }
    const text = transaction.newDoc.toString();
    return decorations(
      text,
      transaction.isUserEvent("input.type") ? transaction.state.selection.main.head : undefined,
      value.hasSkillSyntax ? value.maxCommandNameLength : undefined,
    );
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.ranges),
    EditorView.atomicRanges.of((view) => view.state.field(field).ranges),
  ],
});

export function composerSkillExtension(input: HTMLTextAreaElement) {
  return [
    skillDecorations,
    ViewPlugin.define((view) => ({
      destroy: subscribeSlashCommands(() => {
        view.dispatch({
          effects: skillCatalogChanged.of(
            view.composing ? view.state.selection.main.head : undefined,
          ),
        });
      }),
    })),
    composerAtomicEditing(
      (state) => state.field(skillDecorations, false)?.ranges ?? Decoration.none,
      undefined,
      (state, from) => (state.sliceDoc(from, from + 1) === "/" ? /^\S/u : /^[-a-zA-Z0-9_:]/u),
      () => !input.disabled && !input.readOnly,
    ),
  ];
}
