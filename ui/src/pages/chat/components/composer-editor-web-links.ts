import { invertedEffects } from "@codemirror/commands";
import { EditorState, MapMode, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { findMarkdownCodeSpans } from "../../../../../packages/markdown-core/src/markdown-code-regions.js";
import { createIconElement } from "../../../components/markdown-icon.ts";
import { matchMarkdownWebLinks } from "../../../components/markdown-web-links.ts";
import { listen } from "../../../lib/reactive/listener.ts";

const webScheme = /https?:\/\//iu;
const schemeOverlap = "https://".length - 1;
const restoreEditing = StateEffect.define<number>({
  map: (from, changes) => changes.mapPos(from, 1, MapMode.TrackAfter) ?? undefined,
});

class WebLinkChip extends WidgetType {
  constructor(
    readonly raw: string,
    readonly label: string,
  ) {
    super();
  }

  override eq(other: WebLinkChip) {
    return this.raw === other.raw;
  }

  toDOM(view: EditorView) {
    const chip = view.dom.ownerDocument.createElement("button");
    chip.type = "button";
    chip.className = "chat-composer-link chat-composer-web-link";
    chip.title = this.raw;
    chip.setAttribute("aria-label", this.raw);
    chip.append(createIconElement("globe", chip.ownerDocument), this.label);
    listen(chip, "click", () => {
      const anchor = view.posAtDOM(chip) + this.raw.length;
      view.dispatch({ selection: { anchor }, userEvent: "select.webLink", scrollIntoView: true });
      view.focus();
    });
    return chip;
  }
}

export function webLinkDecorations(
  text: string,
  editingAt?: number,
  revealEndFrom: "any" | number | null = "any",
) {
  if (!webScheme.test(text)) {
    return null;
  }
  const { matches, spans } = matchMarkdownWebLinks(text);
  const excluded = findMarkdownCodeSpans(text);
  excluded.push(...spans);
  let editing: { from: number; to: number } | undefined;
  const ranges = Decoration.set(
    matches.flatMap(({ raw, index: from, lastIndex: to }) => {
      if (excluded.some(([start, end]) => from < end && to > start) || text[from - 1] === "\\") {
        return [];
      }
      if (
        editingAt !== undefined &&
        editingAt > from &&
        (editingAt < to ||
          (editingAt === to && revealEndFrom === from) ||
          (revealEndFrom === "any" && !/\s/u.test(text.slice(to, editingAt))))
      ) {
        editing = { from, to: Math.max(to, editingAt) };
        return [];
      }
      const url = URL.parse(raw);
      if (
        !url ||
        url.username ||
        url.password ||
        text[to] === "@" ||
        (text[to] === ":" && /\S/u.test(text[to + 1] ?? ""))
      ) {
        return [];
      }
      const label = url.host + (url.pathname === "/" ? "" : url.pathname);
      return [Decoration.replace({ widget: new WebLinkChip(raw, label) }).range(from, to)];
    }),
  );
  return { ranges, editing, matches };
}

export function outsideWebLinks(
  links: ReturnType<typeof webLinkDecorations>,
  from: number,
  to: number,
) {
  return !links?.matches.some(({ index, sourceEnd }) => from < sourceEnd && to > index);
}

export const composerWebLinkExtension = StateField.define<ReturnType<typeof webLinkDecorations>>({
  create: (state) => webLinkDecorations(state.doc.toString()),
  update(previous, tr) {
    if (!previous && tr.docChanged) {
      let found = false;
      tr.changes.iterChangedRanges((_from, _to, start, end) => {
        found ||= webScheme.test(
          tr.newDoc.sliceString(Math.max(0, start - schemeOverlap), end + schemeOverlap),
        );
      });
      if (!found) {
        return null;
      }
    }
    const { head } = tr.newSelection.main;
    const reveal = tr.isUserEvent("select.webLink");
    if (!tr.docChanged && !reveal) {
      if (!tr.selection || !previous) {
        return previous;
      }
      const { editing, ranges } = previous;
      if (editing && editing.from < head && head <= editing.to) {
        return previous;
      }
      const chip = ranges.iter(head);
      if (!editing && !(chip.value && chip.from < head && head < chip.to)) {
        return previous;
      }
    }
    const paste = tr.isUserEvent("input.paste");
    const active = previous?.editing;
    const selection = tr.startState.selection.main;
    const editing =
      reveal ||
      tr.isUserEvent("input.type") ||
      tr.isUserEvent("delete") ||
      !tr.docChanged ||
      (paste && active && selection.from > active.from && selection.to <= active.to);
    if (tr.isUserEvent("undo") || tr.isUserEvent("redo")) {
      const restored = tr.effects.find((effect) => effect.is(restoreEditing));
      const from =
        restored?.value ?? (active ? tr.changes.mapPos(active.from, 1, MapMode.TrackAfter) : null);
      return webLinkDecorations(tr.newDoc.toString(), head, from);
    }
    return webLinkDecorations(
      tr.newDoc.toString(),
      editing || paste ? head : undefined,
      editing ? "any" : null,
    );
  },
  provide: (field) => [
    invertedEffects.of((tr) => {
      const active = tr.startState.field(field)?.editing;
      return tr.docChanged && active ? [restoreEditing.of(active.from)] : [];
    }),
    EditorView.decorations.compute([field, EditorState.readOnly], (state) =>
      state.readOnly ? Decoration.none : (state.field(field)?.ranges ?? Decoration.none),
    ),
  ],
});
