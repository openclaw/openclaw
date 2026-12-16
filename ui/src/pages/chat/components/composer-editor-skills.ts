import { Compartment, Facet, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { createIconElement } from "../../../components/markdown-icon.ts";
import { SLASH_COMMANDS, type SlashCommandDef } from "../../../lib/chat/commands.ts";
import {
  readComposerSkillReferences,
  subscribeSlashCommands,
  type ComposerSkillReference,
} from "../../../lib/chat/skill-references.ts";
import { composerAtomicEditing } from "./composer-editor-atomic.ts";
import type { ComposerEditorOptions } from "./composer-editor-view.tsx";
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
  hasDollar: false,
  plain: true,
  images: false,
  firstContent: -1,
  maxCommandNameLength: 0,
};

const skillCommands = Facet.define<readonly SlashCommandDef[], readonly SlashCommandDef[]>({
  combine: (values) => values[0] ?? SLASH_COMMANDS,
});

function decorations(
  value: string,
  commands: readonly SlashCommandDef[],
  editingAt?: number,
  maxCommandNameLength?: number,
) {
  if (!value.includes("$")) {
    return noSkillDecorations;
  }
  let editing: ComposerSkillReference | undefined;
  const ranges = Decoration.set(
    readComposerSkillReferences(value, undefined, commands).flatMap((reference) => {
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
    hasDollar: true,
    plain: !/[`~\t]| {4}/u.test(value),
    images: value.includes("!["),
    firstContent: value.search(/\S/u),
    maxCommandNameLength:
      maxCommandNameLength ??
      commands.reduce((max, command) => Math.max(max, command.name.length), 0),
  };
}

const skillCatalogChanged = StateEffect.define<number | undefined>();

const skillDecorations = StateField.define<ReturnType<typeof decorations>>({
  create: (state) => decorations(state.doc.toString(), state.facet(skillCommands)),
  update(value, transaction) {
    const refreshed = transaction.effects.find((effect) => effect.is(skillCatalogChanged));
    const commands = transaction.state.facet(skillCommands);
    if (refreshed || commands !== transaction.startState.facet(skillCommands)) {
      if (!value.hasDollar && !transaction.docChanged) {
        return value;
      }
      return decorations(
        transaction.newDoc.toString(),
        commands,
        refreshed?.value ?? value.editing?.end,
      );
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
    let hasDollar = value.hasDollar;
    if (!hasDollar) {
      transaction.changes.iterChanges((_from, _to, _newFrom, _newTo, inserted) => {
        hasDollar ||= inserted.toString().includes("$");
      });
      if (!hasDollar) {
        return value;
      }
    }
    let reparse = value.images || value.editing !== undefined;
    transaction.changes.iterChanges((from, to, newFrom, newTo, inserted) => {
      if (reparse) {
        return;
      }
      const doc = transaction.startState.doc;
      const removed = doc.sliceString(from, to);
      const added = inserted.toString();
      const line = !value.plain ? doc.lineAt(from) : undefined;
      reparse =
        from <= value.firstContent ||
        /[$`~\t\\[\]!|]/u.test(removed + added) ||
        (line !== undefined &&
          (from <= line.from + 4 ||
            /^[ \t]/u.test(line.text) ||
            /^ {0,3}(?:[\d>#*+_=:-]|`{3,}|~{3,})/u.test(line.text) ||
            /[\r\n]/u.test(removed + added))) ||
        /[$`~\\[\]!|]/u.test(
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
      return { ...value, ranges: value.ranges.map(transaction.changes) };
    }
    const text = transaction.newDoc.toString();
    return decorations(
      text,
      commands,
      transaction.isUserEvent("input.type") ? transaction.state.selection.main.head : undefined,
      value.hasDollar ? value.maxCommandNameLength : undefined,
    );
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.ranges),
    EditorView.atomicRanges.of((view) => view.state.field(field).ranges),
  ],
});

export function composerSkillExtension(
  input: HTMLTextAreaElement,
  getCommands?: () => readonly SlashCommandDef[],
): ComposerEditorOptions {
  const catalog = new Compartment();
  return {
    sync: getCommands
      ? (view) => {
          const commands = getCommands();
          return commands === view.state.facet(skillCommands)
            ? []
            : [
                catalog.reconfigure(skillCommands.of(commands)),
                skillCatalogChanged.of(view.composing ? view.state.selection.main.head : undefined),
              ];
        }
      : undefined,
    extensions: [
      catalog.of(getCommands ? skillCommands.of(getCommands()) : []),
      skillDecorations,
      getCommands
        ? []
        : ViewPlugin.define((view) => ({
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
        /^[-a-zA-Z0-9_:]/u,
        () => !input.disabled && !input.readOnly,
      ),
    ],
  };
}
